// Reads the buttons of the window in front through Windows UI Automation.
// It runs in its own process, because a single app that doesn't answer can block
// it for good. Requests carry only a process ID, flags, a window token and a point.
//
// Releases contain it already built and signed, so nothing is compiled on
// people's computers. Build it with "npm run windows-helper".
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;

[assembly: AssemblyTitle("Opensky screen controls")]
[assembly: AssemblyProduct("Opensky")]
[assembly: AssemblyVersion("1.0.0.0")]

public sealed class ControlInfo {
  public string id, role, name;
  public double x, y, width, height;
  public bool? state;

  public bool Same(ControlInfo other) {
    return other != null && id == other.id && role == other.role && name == other.name &&
      x == other.x && y == other.y && width == other.width && height == other.height &&
      state == other.state;
  }
}

public sealed class Place {
  public string id;
  public double x, y, width, height;

  public static Place From(Rect box) {
    return box.IsEmpty || box.Width < 1 || box.Height < 1 ? null :
      new Place { x = box.X, y = box.Y, width = box.Width, height = box.Height };
  }
}

public sealed class FocusInfo {
  public string window;
  public Place frame, field, outer, visible;
}

public sealed class ActiveWindow {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr window);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out WindowRect rect);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(
    IntPtr window, int attribute, out WindowRect rect, int size);
  struct WindowRect {
    public int left, top, right, bottom;
    public Place Box() {
      return new Place { x = left, y = top, width = right - left, height = bottom - top };
    }
  }
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, int flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Pixel point);
  struct Pixel { public int x, y; }

  public string window;
  public List<ControlInfo> controls = new List<ControlInfo>();
  public bool truncated;
  public bool pointerOnly;
  readonly IntPtr handle;
  readonly Pixel? anchor;
  readonly int owner, self;
  readonly AutomationElement root;
  readonly CacheRequest cache = new CacheRequest();
  readonly TreeWalker walker = TreeWalker.ControlViewWalker;
  readonly Stopwatch timer = Stopwatch.StartNew();
  int remaining = 512;
  AutomationElement target;

  static string Identity(AutomationElement element, string prefix) {
    int[] id = element.GetRuntimeId();
    if (id == null || id.Length == 0) throw new InvalidOperationException();
    using (var sha = SHA256.Create()) {
      var bytes = Encoding.UTF8.GetBytes(prefix + ":" + String.Join(".", id));
      return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }
  }

  public ActiveWindow(int self) : this(self, null) {}

  public ActiveWindow(int self, int x, int y) : this(self, new Pixel { x = x, y = y }) {}

  ActiveWindow(int self, Pixel? point) {
    this.self = self;
    // PER_MONITOR_AWARE_V2 keeps the native hit test in UIA physical pixels.
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
      throw new InvalidOperationException();
    anchor = point;
    handle = point.HasValue ? GetAncestor(WindowFromPoint(point.Value), 2) : GetForegroundWindow();
    GetWindowThreadProcessId(handle, out owner);
    if (self <= 0 || owner == self || owner <= 0 || !Active()) throw new InvalidOperationException();
    root = AutomationElement.FromHandle(handle);
    if (root.Current.ProcessId == self || root.Current.IsPassword || root.Current.IsOffscreen)
      throw new InvalidOperationException();
    using (var app = Process.GetProcessById(owner))
      window = Identity(root, owner + ":" + app.StartTime.Ticks + ":" + handle);
    cache.Add(AutomationElement.ControlTypeProperty);
    cache.Add(AutomationElement.ProcessIdProperty);
    cache.Add(AutomationElement.IsPasswordProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    cache.Add(AutomationElement.IsEnabledProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
    cache.Add(AutomationElement.IsTogglePatternAvailableProperty);
    cache.Add(AutomationElement.IsSelectionItemPatternAvailableProperty);
    cache.Add(AutomationElement.IsInvokePatternAvailableProperty);
    cache.Add(AutomationElement.NativeWindowHandleProperty);
  }

  public bool Active() {
    int pid;
    var front = GetForegroundWindow();
    bool visible = anchor.HasValue ?
      front != IntPtr.Zero && front != handle && GetAncestor(WindowFromPoint(anchor.Value), 2) == handle :
      front == handle;
    return handle != IntPtr.Zero && visible &&
      GetWindowThreadProcessId(handle, out pid) != 0 && pid == owner &&
      IsWindowVisible(handle) && IsWindowEnabled(handle) && !IsIconic(handle);
  }

  // Which control gets the keys. Only an opaque ID and a place. Its name, kind
  // and text are never asked for.
  public static FocusInfo Focus(int self) {
    var view = new ActiveWindow(self);
    var info = new FocusInfo {
      window = view.window, frame = Place.From(view.root.Current.BoundingRectangle)
    };
    try {
      var element = AutomationElement.FocusedElement;
      if (element != null && element.Current.ProcessId != self && element.Current.HasKeyboardFocus &&
          !Automation.Compare(element, view.root)) {
        var field = Place.From(element.Current.BoundingRectangle);
        if (field != null) {
          field.id = Identity(element, view.window);
          info.field = field;
        }
      }
    } catch (Exception) {
      info.field = null;
    }
    // GetWindowRect includes invisible resize borders on maximized windows.
    // DWM reports the visible frame in the same physical screen coordinates.
    WindowRect outer, visible;
    if (IsZoomed(view.handle) && GetWindowRect(view.handle, out outer) &&
        DwmGetWindowAttribute(view.handle, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */,
          out visible, Marshal.SizeOf(typeof(WindowRect))) == 0) {
      info.outer = outer.Box();
      info.visible = visible.Box();
    }
    return view.Active() ? info : null;
  }

  bool Allowed(AutomationElement element) {
    var info = element.Cached;
    var type = info.ControlType;
    return info.ProcessId > 0 && info.ProcessId != self && info.IsEnabled && !info.IsPassword && !info.IsOffscreen &&
      type != ControlType.Edit && type != ControlType.ComboBox && type != ControlType.Spinner &&
      (type != ControlType.Window || Inner(info.NativeWindowHandle));
  }

  // Settings, Calculator and other Store apps draw everything in a window inside
  // of the one in front. A dialog has its own, and is only read once it's in front.
  bool Inner(int native) {
    return native == 0 || GetAncestor(new IntPtr(native), 2 /* GA_ROOT */) == handle;
  }

  static string Role(ControlType type) {
    if (type == ControlType.Button) return "button";
    if (type == ControlType.Hyperlink) return "link";
    if (type == ControlType.CheckBox) return "checkbox";
    if (type == ControlType.TabItem) return "tab";
    if (type == ControlType.RadioButton) return "radio";
    if (type == ControlType.MenuItem) return "menuitem";
    if (type == ControlType.ListItem || type == ControlType.TreeItem) return "listitem";
    return null;
  }

  AutomationElement Hit(int x, int y, AutomationElement expected = null) {
    var hwnd = WindowFromPoint(new Pixel { x = x, y = y });
    if (hwnd == IntPtr.Zero || GetAncestor(hwnd, 2 /* GA_ROOT */) != handle) return null;
    var element = AutomationElement.FromPoint(new Point(x, y));
    // A button's caption or icon can be the deepest element at its center. In a
    // list it can be a group of them, or a detail such as the date of a file.
    for (int i = 0; i < 4 && element != null; i++) {
      if (expected != null && Automation.Compare(element, expected)) return element;
      var type = element.Current.ControlType;
      if (type != ControlType.Text && type != ControlType.Image &&
          type != ControlType.Group && type != ControlType.Edit) return element;
      element = walker.GetParent(element);
    }
    return null;
  }

  // Ignore UIA defaults. A missing pattern must never look like "off".
  static bool? State(AutomationElement element, string role) {
    if (role == "checkbox" || role == "switch") {
      var value = element.GetCurrentPropertyValue(TogglePattern.ToggleStateProperty, true);
      if (value is ToggleState) {
        if ((ToggleState)value == ToggleState.On) return true;
        if ((ToggleState)value == ToggleState.Off) return false;
      }
    } else if (role == "radio" || role == "tab") {
      return element.GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty, true) as bool?;
    } else if (role == "menuitem") {
      var value = element.GetCurrentPropertyValue(ExpandCollapsePattern.ExpandCollapseStateProperty, true);
      if (value is ExpandCollapseState) {
        if ((ExpandCollapseState)value == ExpandCollapseState.Expanded) return true;
        if ((ExpandCollapseState)value == ExpandCollapseState.Collapsed) return false;
      }
    }
    return null;
  }

  ControlInfo Read(AutomationElement element) {
    var info = element.Cached;
    string role = Role(info.ControlType);
    var box = info.BoundingRectangle;
    if (role == null || box.IsEmpty || box.Width < 1 || box.Height < 1) return null;
    // A bullet point on a web page is a list item too, but there's nothing to choose.
    if (role == "listitem" &&
        !(bool)element.GetCachedPropertyValue(AutomationElement.IsSelectionItemPatternAvailableProperty) &&
        !(bool)element.GetCachedPropertyValue(AutomationElement.IsInvokePatternAvailableProperty))
      return null;
    int x = checked((int)Math.Floor(box.X + box.Width / 2));
    int y = checked((int)Math.Floor(box.Y + box.Height / 2));
    var hit = Hit(x, y, element);
    if (hit == null || !Automation.Compare(element, hit)) return null;
    if (role == "button" && (bool)element.GetCachedPropertyValue(AutomationElement.IsTogglePatternAvailableProperty))
      role = "switch";
    // Never cache Name across the tree or inspect text/value patterns.
    string name = element.Current.Name;
    if (String.IsNullOrWhiteSpace(name) || name.Length > 96) return null;
    return new ControlInfo {
      id = Identity(element, info.ProcessId.ToString()), role = role, name = name,
      state = State(element, role),
      x = box.X, y = box.Y, width = box.Width, height = box.Height
    };
  }

  bool Done(bool named) {
    // A local name lookup must finish the walk to establish uniqueness.
    // Keep the ordinary model map small even on a busy desktop.
    if (remaining <= 0 || timer.ElapsedMilliseconds >= (named ? 3000 : 600) ||
        (!named && controls.Count >= 96))
      truncated = true;
    return truncated;
  }

  public void Walk(bool named) { Visit(root, 0, named); }

  void Visit(AutomationElement parent, int depth, bool named) {
    if (Done(named) || (!named && depth >= 32)) return;
    var node = walker.GetFirstChild(parent, cache);
    if (depth >= 32 && node != null) { truncated = true; return; }
    while (node != null && !Done(named)) {
      remaining--;
      if (Allowed(node)) {
        var row = Read(node);
        if (row != null) controls.Add(row);
        Visit(node, depth + 1, named);
      }
      if (Done(named)) return;
      node = walker.GetNextSibling(node, cache);
    }
  }

  public void Probe(int x, int y) {
    var hit = Hit(x, y);
    if (hit == null) return;
    var node = hit.GetUpdatedCache(cache);
    var ancestor = node;
    for (int depth = 0; depth < 32 && ancestor != null; depth++) {
      if (!Allowed(ancestor)) return;
      ancestor = walker.GetParent(ancestor, cache);
      if (ancestor != null && Automation.Compare(ancestor, root)) {
        var row = Read(node);
        if (row == null) return;
        // A visible button may have no InvokePattern. Keep its identity for
        // read-only checks, but never arm an invocation for that button.
        object pattern;
        pointerOnly = row.role == "button" &&
          !node.TryGetCurrentPattern(InvokePattern.Pattern, out pattern);
        if (!pointerOnly) target = node;
        controls.Add(row);
        return;
      }
    }
  }

  public static Dictionary<string, object> TitleBarButton(int self, string kind, int right, int top, int dpi) {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return null;
    IntPtr handle = GetForegroundWindow();
    int owner;
    GetWindowThreadProcessId(handle, out owner);
    if (self <= 0 || owner <= 0 || owner == self || !IsWindowVisible(handle) || IsIconic(handle))
      return null;
    string want = (kind ?? "").Trim().ToLowerInvariant();
    if (want != "close" && want != "minimize" && want != "maximize" && want != "restore")
      return null;
    double scale = (dpi > 0 ? dpi : 96) / 96.0;
    int stripH = (int)Math.Round(80 * scale);
    int stripW = (int)Math.Round(280 * scale);
    var root = AutomationElement.FromHandle(handle);
    var btnCond = new PropertyCondition(
      AutomationElement.ControlTypeProperty,
      ControlType.Button
    );
    var cache = new CacheRequest();
    cache.Add(AutomationElement.NameProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    using (cache.Activate()) {
      var btns = root.FindAll(TreeScope.Descendants, btnCond);
      AutomationElement best = null;
      double bestRight = double.NegativeInfinity;
      foreach (AutomationElement btn in btns) {
        string name = (btn.Cached.Name ?? "").Trim().ToLowerInvariant();
        bool match =
          (want == "close" && (name == "close" || name == "close window")) ||
          (want == "minimize" && name == "minimize") ||
          (want == "maximize" && name == "maximize") ||
          (want == "restore" && (name == "restore" || name == "restore down"));
        if (!match) continue;
        var rect = btn.Cached.BoundingRectangle;
        if (rect.IsEmpty || rect.Width <= 0 || rect.Height <= 0 || btn.Cached.IsOffscreen)
          continue;
        double cx = rect.X + rect.Width / 2;
        double cy = rect.Y + rect.Height / 2;
        if (cx < right - stripW || cx > right + 4 || cy < top - 4 || cy > top + stripH)
          continue;
        if (rect.X + rect.Width > bestRight) {
          bestRight = rect.X + rect.Width;
          best = btn;
        }
      }
      if (best != null) {
        var r = best.Cached.BoundingRectangle;
        return new Dictionary<string, object> {
          { "x", (int)Math.Floor(r.X + r.Width / 2) },
          { "y", (int)Math.Floor(r.Y + r.Height / 2) }
        };
      }
    }
    return null;
  }

  [DllImport("user32.dll")] static extern IntPtr FindWindow(string cls, string name);

  static string NormalizeTaskbarName(string raw) {
    string s = (raw ?? "").Trim();
    if (s.EndsWith(" pinned", StringComparison.OrdinalIgnoreCase))
      s = s.Substring(0, s.Length - 7).Trim();
    int dash = s.IndexOf(" - ", StringComparison.Ordinal);
    if (dash > 0) {
      string tail = s.Substring(dash + 3).ToLowerInvariant();
      if (tail.Contains("running window")) s = s.Substring(0, dash).Trim();
    }
    return s;
  }

  static string CollapseToken(string raw) {
    var sb = new StringBuilder();
    foreach (char ch in (raw ?? "").ToLowerInvariant())
      if (char.IsLetterOrDigit(ch)) sb.Append(ch);
    return sb.ToString();
  }

  // Only an app result in Windows Search, never a similarly named file or website.
  public static Dictionary<string, object> StartResult(string query) {
    if (String.IsNullOrWhiteSpace(query) || SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return null;
    var handle = GetForegroundWindow();
    int pid;
    if (handle == IntPtr.Zero || GetWindowThreadProcessId(handle, out pid) == 0) return null;
    using (var proc = Process.GetProcessById(pid)) {
      string owner = proc.ProcessName.ToLowerInvariant();
      if (owner != "searchhost" && owner != "searchapp" && owner != "searchui" && owner != "startmenuexperiencehost") return null;
    }
    var root = AutomationElement.FromHandle(handle);
    var cache = new CacheRequest();
    cache.Add(AutomationElement.NameProperty);
    cache.Add(AutomationElement.ControlTypeProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    cache.Add(AutomationElement.IsEnabledProperty);
    Dictionary<string, object> hit = null;
    using(cache.Activate()) {
      var choices = root.FindAll(TreeScope.Descendants, new OrCondition(
        new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.ListItem),
        new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Button),
        new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.DataItem),
        new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Hyperlink)));
      foreach (AutomationElement el in choices) {
        var data = el.Cached;
        if (!data.IsEnabled || data.IsOffscreen) continue;
        string label = (data.Name ?? "").Trim().ToLowerInvariant();
        string target = query.Trim().ToLowerInvariant();
        if (!(label == target + ", app" || label.StartsWith(target + ", app,") ||
              label == target + " app" || label == target + ", desktop app" ||
              label == target + ", system" || label.StartsWith(target + ", system,"))) continue;
        Rect r = data.BoundingRectangle;
        if (r.IsEmpty || r.Width < 4 || r.Height < 4) continue;
        int x=(int)(r.X+r.Width/2), y=(int)(r.Y+r.Height/2);
        if (GetAncestor(WindowFromPoint(new Pixel{x=x,y=y}),2)!=handle) continue;
        if(hit!=null)return null;
        hit=new Dictionary<string, object>{{"x",x},{"y",y}};
      }
    }
    return handle==GetForegroundWindow()?hit:null;
  }

  public static Dictionary<string, object> TaskbarButton(string query) {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return null;
    string q = (query ?? "").Trim().ToLowerInvariant();
    if (string.IsNullOrEmpty(q)) return null;
    IntPtr tray = FindWindow("Shell_TrayWnd", null);
    if (tray == IntPtr.Zero || !IsWindowVisible(tray)) return null;
    var root = AutomationElement.FromHandle(tray);
    var btnCond = new PropertyCondition(
      AutomationElement.ControlTypeProperty,
      ControlType.Button
    );
    var cache = new CacheRequest();
    cache.Add(AutomationElement.NameProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    string qCollapse = CollapseToken(q);
    // Strict alias table only for well-known canonical names (never substitute unrelated apps).
    string[] aliases = new string[0];
    if (qCollapse == "vscode" || qCollapse == "code") aliases = new[] { "visualstudiocode", "vscode" };
    else if (qCollapse == "files" || qCollapse == "explorer") aliases = new[] { "fileexplorer" };
    else if (qCollapse == "brave" || qCollapse == "bravebrowser") aliases = new[] { "brave", "bravebrowser" };
    else if (qCollapse == "chrome" || qCollapse == "googlechrome") aliases = new[] { "googlechrome", "chrome" };
    else if (qCollapse == "edge" || qCollapse == "microsoftedge") aliases = new[] { "microsoftedge", "edge" };
    else if (qCollapse == "terminal" || qCollapse == "windowsterminal") aliases = new[] { "terminal", "windowsterminal" };
    else if (qCollapse == "grokbot") aliases = new[] { "grokbot" };
    else if (qCollapse == "teams") aliases = new[] { "microsoftteams", "teams" };

    using (cache.Activate()) {
      var btns = root.FindAll(TreeScope.Descendants, btnCond);
      foreach (AutomationElement btn in btns) {
        if (btn.Cached.IsOffscreen) continue;
        var r = btn.Cached.BoundingRectangle;
        if (r.IsEmpty || r.Width <= 0 || r.Height <= 0) continue;
        string raw = (btn.Cached.Name ?? "").Trim();
        if (string.IsNullOrEmpty(raw)) continue;
        if (q == "__start__" && raw.Equals("Start", StringComparison.OrdinalIgnoreCase)) {
          return new Dictionary<string, object> {
            { "x", (int)Math.Floor(r.X + r.Width / 2) },
            { "y", (int)Math.Floor(r.Y + r.Height / 2) },
            { "name", raw },
            { "running", false }
          };
        }
        if (q == "__search__" && raw.Equals("Search", StringComparison.OrdinalIgnoreCase)) {
          return new Dictionary<string, object> {
            { "x", (int)Math.Floor(r.X + r.Width / 2) },
            { "y", (int)Math.Floor(r.Y + r.Height / 2) },
            { "name", raw },
            { "running", false }
          };
        }
        if (q.StartsWith("__")) continue;
        string clean = NormalizeTaskbarName(raw);
        string cleanCollapse = CollapseToken(clean);
        bool match =
          clean.Equals(q, StringComparison.OrdinalIgnoreCase) ||
          (!string.IsNullOrEmpty(qCollapse) && cleanCollapse == qCollapse);
        if (!match && aliases.Length > 0) {
          foreach (string a in aliases)
            if (cleanCollapse == a) { match = true; break; }
        }
        if (!match) continue;
        bool running = raw.IndexOf("running window", StringComparison.OrdinalIgnoreCase) >= 0;
        return new Dictionary<string, object> {
          { "x", (int)Math.Floor(r.X + r.Width / 2) },
          { "y", (int)Math.Floor(r.Y + r.Height / 2) },
          { "name", clean },
          { "running", running }
        };
      }
    }
    return null;
  }

  public static Dictionary<string, object> ResolveAction(int self, string action, int right, int top, int dpi, string target = null) {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return null;
    string want = (action ?? "").Trim().ToLowerInvariant();
    if (want == "close_tab") return ActiveTabClose(self, target);
    if (want == "close" || want == "minimize" || want == "maximize" || want == "restore")
      return TitleBarButton(self, want, right, top, dpi);
    if (want != "new_tab" && want != "back" && want != "forward" && want != "reload")
      return null;
    IntPtr handle = GetForegroundWindow();
    int owner;
    GetWindowThreadProcessId(handle, out owner);
    if (self <= 0 || owner <= 0 || owner == self || !IsWindowVisible(handle) || IsIconic(handle))
      return null;
    double scale = (dpi > 0 ? dpi : 96) / 96.0;
    // Limit chrome search to the top tab/toolbar strip so page buttons never match.
    int maxStripY = top + (int)Math.Round(150 * scale);
    var root = AutomationElement.FromHandle(handle);
    var btnCond = new PropertyCondition(
      AutomationElement.ControlTypeProperty,
      ControlType.Button
    );
    var cache = new CacheRequest();
    cache.Add(AutomationElement.NameProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    cache.Add(AutomationElement.IsEnabledProperty);
    using (cache.Activate()) {
      var btns = root.FindAll(TreeScope.Descendants, btnCond);
      foreach (AutomationElement btn in btns) {
        if (btn.Cached.IsOffscreen || !btn.Cached.IsEnabled) continue;
        var r = btn.Cached.BoundingRectangle;
        if (r.IsEmpty || r.Width <= 0 || r.Height <= 0) continue;
        double cy = r.Y + r.Height / 2;
        if (cy < top - 4 || cy > maxStripY) continue;
        string name = (btn.Cached.Name ?? "").Trim().ToLowerInvariant();
        bool match = false;
        if (want == "new_tab") {
          match =
            name == "new tab" ||
            name == "open a new tab" ||
            name == "open new tab" ||
            name == "add tab" ||
            name == "add new tab" ||
            name == "create new tab" ||
            name == "+" ||
            name.StartsWith("new tab (") ||
            name.StartsWith("new tab -");
        } else if (want == "back") {
          match = name == "back" || name == "go back" || name.StartsWith("click to go back");
        } else if (want == "forward") {
          match = name == "forward" || name == "go forward" || name.StartsWith("click to go forward");
        } else if (want == "reload") {
          match =
            name == "reload" ||
            name == "refresh" ||
            name == "reload this page" ||
            name == "refresh this page" ||
            name.StartsWith("reload ");
        }
        if (!match) continue;
        return new Dictionary<string, object> {
          { "x", (int)Math.Floor(r.X + r.Width / 2) },
          { "y", (int)Math.Floor(r.Y + r.Height / 2) },
          { "name", btn.Cached.Name ?? "" }
        };
      }
    }
    return null;
  }

  static int TabIndex(string target, int count) {
    if (count <= 0) return -1;
    string t = (target ?? "").Trim().ToLowerInvariant();
    if (t == "first" || t == "1" || t == "1st") return 0;
    if (t == "second" || t == "2" || t == "2nd") return 1;
    if (t == "third" || t == "3" || t == "3rd") return 2;
    if (t == "fourth" || t == "4" || t == "4th") return 3;
    if (t == "fifth" || t == "5" || t == "5th") return 4;
    if (t == "sixth" || t == "6" || t == "6th") return 5;
    if (t == "seventh" || t == "7" || t == "7th") return 6;
    if (t == "eighth" || t == "8" || t == "8th") return 7;
    if (t == "ninth" || t == "9" || t == "9th") return 8;
    if (t == "last") return count - 1;
    int num;
    if (int.TryParse(t, out num) && num >= 1 && num <= count) return num - 1;
    return -1;
  }

  public static Dictionary<string, object> ActiveTabClose(int self, string target = null) {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return null;
    IntPtr handle = GetForegroundWindow();
    int owner;
    GetWindowThreadProcessId(handle, out owner);
    if (self <= 0 || owner <= 0 || owner == self || !IsWindowVisible(handle) || IsIconic(handle))
      return null;
    var root = AutomationElement.FromHandle(handle);
    var tabCond = new PropertyCondition(
      AutomationElement.ControlTypeProperty,
      ControlType.TabItem
    );
    var rawTabs = root.FindAll(TreeScope.Descendants, tabCond);
    var visibleTabs = new List<AutomationElement>();
    foreach (AutomationElement t in rawTabs) {
      var tr = t.Current.BoundingRectangle;
      if (!tr.IsEmpty && tr.Width > 0 && tr.Height > 0 && !t.Current.IsOffscreen)
        visibleTabs.Add(t);
    }
    if (visibleTabs.Count == 0) return null;
    // Sort tabs left-to-right so "first", "second", "last" match visual order.
    visibleTabs.Sort((a, b) => a.Current.BoundingRectangle.X.CompareTo(b.Current.BoundingRectangle.X));

    string q = (target ?? "").Trim().ToLowerInvariant();
    bool wantActive = string.IsNullOrEmpty(q) || q == "current" || q == "active" || q == "this";
    AutomationElement chosen = null;
    if (wantActive) {
      foreach (AutomationElement t in visibleTabs) {
        object pat;
        if (!t.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) continue;
        if (((SelectionItemPattern)pat).Current.IsSelected) { chosen = t; break; }
      }
    } else {
      int idx = TabIndex(q, visibleTabs.Count);
      if (idx >= 0 && idx < visibleTabs.Count) {
        chosen = visibleTabs[idx];
      } else {
        // Match by visible tab title keyword (e.g. "youtube", "github").
        foreach (AutomationElement t in visibleTabs) {
          string nm = (t.Current.Name ?? "").ToLowerInvariant();
          if (nm.Contains(q)) { chosen = t; break; }
        }
      }
    }
    if (chosen == null) return null;

    var btnCond = new PropertyCondition(
      AutomationElement.ControlTypeProperty,
      ControlType.Button
    );
    var btnCache = new CacheRequest();
    btnCache.Add(AutomationElement.NameProperty);
    btnCache.Add(AutomationElement.BoundingRectangleProperty);
    btnCache.Add(AutomationElement.IsOffscreenProperty);
    using (btnCache.Activate()) {
      var btns = chosen.FindAll(TreeScope.Descendants, btnCond);
      foreach (AutomationElement btn in btns) {
        string name = btn.Cached.Name ?? "";
        if (name.IndexOf("close", StringComparison.OrdinalIgnoreCase) < 0) continue;
        var rect = btn.Cached.BoundingRectangle;
        if (!rect.IsEmpty && rect.Width > 0 && rect.Height > 0 && !btn.Cached.IsOffscreen) {
          return new Dictionary<string, object> {
            { "x", (int)Math.Floor(rect.X + rect.Width / 2) },
            { "y", (int)Math.Floor(rect.Y + rect.Height / 2) },
            { "name", chosen.Current.Name ?? "" }
          };
        }
      }
    }
    // Background tabs may hide their Close button until activated.
    // Return the tab center so Opensky can click to select it first, then close it.
    if (!wantActive) {
      var cr = chosen.Current.BoundingRectangle;
      if (!cr.IsEmpty && cr.Width > 0 && cr.Height > 0) {
        return new Dictionary<string, object> {
          { "x", (int)Math.Floor(cr.X + cr.Width / 2) },
          { "y", (int)Math.Floor(cr.Y + cr.Height / 2) },
          { "name", chosen.Current.Name ?? "" },
          { "needsSelect", true }
        };
      }
    }
    return null;
  }

  public bool Press() {
    object pattern;
    if (target == null || controls.Count != 1 || controls[0].role != "button" ||
        !target.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) return false;
    var current = target.GetUpdatedCache(cache);
    if (!Allowed(current) || !controls[0].Same(Read(current)) ||
        !current.Current.IsEnabled || !Active()) return false;
    ((InvokePattern)pattern).Invoke();
    return true;
  }
}

// Reads one request per line from Opensky and answers on its own output. It has
// no window, opens no files and no connections, and ends with its input.
public static class Helper {
  static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 1 << 20 };
  static StreamWriter writer;

  static void Send(object value) { writer.WriteLine(json.Serialize(value)); }

  static object Get(IDictionary<string, object> request, string key) {
    object value;
    return request.TryGetValue(key, out value) ? value : null;
  }
  static int Number(IDictionary<string, object> request, string key) {
    object value = Get(request, key);
    return value is int ? (int)value : 0;
  }
  static bool Flag(IDictionary<string, object> request, string key) {
    object value = Get(request, key);
    return value is bool && (bool)value;
  }

  [MTAThread]
  public static int Main() {
    writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    try {
      string line = reader.ReadLine();
      if (line == null) return 0;
      var request = json.Deserialize<Dictionary<string, object>>(line);
      return Flag(request, "follow") ? Follow(reader, line) : Once(reader, request);
    } catch (Exception) {
      // The reason could quote another app, so only say that it failed.
      return 1;
    }
  }

  // Starting takes a moment, so this one stays and answers until its input
  // closes. It only reads, and looks again every time.
  static int Follow(TextReader reader, string line) {
    for (; line != null; line = reader.ReadLine()) {
      var request = json.Deserialize<Dictionary<string, object>>(line);
      int self = Number(request, "self");
      var window = Get(request, "window") as string;
      var reply = new Dictionary<string, object> { { "id", Get(request, "id") }, { "focus", null } };
      try {
        if (Flag(request,"startResult") && self!=0) {
          reply["startResult"]=ActiveWindow.StartResult(Get(request,"query") as string);
        } else if (Flag(request, "taskbarButton")) {
          reply["taskbarButton"] = ActiveWindow.TaskbarButton(
            Get(request, "query") as string
          );
        } else if (Flag(request, "resolveAction") && self != 0) {
          reply["resolveAction"] = ActiveWindow.ResolveAction(
            self,
            Get(request, "action") as string,
            Number(request, "right"),
            Number(request, "top"),
            Number(request, "dpi"),
            Get(request, "target") as string
          );
        } else if (Flag(request, "titleButton") && self != 0) {
          reply["titleButton"] = ActiveWindow.TitleBarButton(
            self,
            Get(request, "kind") as string,
            Number(request, "right"),
            Number(request, "top"),
            Number(request, "dpi")
          );
        } else if (Flag(request, "tabClose") && self != 0) {
          reply["tabClose"] = ActiveWindow.ActiveTabClose(
            self,
            Get(request, "target") as string
          );
        } else if (Flag(request, "named") && self != 0) {
          // Never cache a previous walk. Only the process is reused.
          var view = new ActiveWindow(self);
          view.Walk(true);
          if (view.Active()) reply["view"] = view;
        } else if (window != null) {
          var view = new ActiveWindow(self);
          if (view.window == window) {
            view.Probe(Number(request, "x"), Number(request, "y"));
            if (view.Active()) reply["view"] = view;
          }
        } else if (self != 0) reply["focus"] = ActiveWindow.Focus(self);
      } catch (Exception) {
        // An app that can't be read right now is unknown.
      }
      Send(reply);
    }
    return 0;
  }

  static int Once(TextReader reader, IDictionary<string, object> request) {
    // Starting took until here. From now on the app is being asked.
    Send("ready");
    int self = Number(request, "self");
    var at = Get(request, "at") as IDictionary<string, object>;
    var window = Get(request, "window") as string;
    var view = at == null ? new ActiveWindow(self) :
      new ActiveWindow(self, Number(at, "x"), Number(at, "y"));
    if (window == null) view.Walk(Flag(request, "named"));
    else if (window != view.window) return 1;
    else view.Probe(Number(request, "x"), Number(request, "y"));
    if (!view.Active()) return 1;
    Send(view);
    if (Flag(request, "press") && reader.ReadLine() == "invoke") Send(view.Press());
    return 0;
  }
}

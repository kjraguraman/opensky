// Search from a visibly opened Start menu. A changed foreground PID alone
// cannot identify Search. Never press Enter on an unverified best match.
async function launchFromStart(
  name,
  { signal, button, foreground, click, type, typing, result, sleep },
) {
  const check = () => signal.throwIfAborted();
  const menu = () => /^StartMenuExperienceHost\.exe$/i.test(foreground() || "");
  const search = () =>
    /^(SearchHost|SearchApp|SearchUI|StartMenuExperienceHost)\.exe$/i.test(
      foreground() || "",
    );
  check();
  const start = await button();
  check();
  if (!start) throw Error("Could not find the Windows Start button.");
  await click(start, async () => {
    const now = await button();
    if (!now || now.x !== start.x || now.y !== start.y)
      throw Error("Start moved. I did not click.");
  });
  for (let i = 0; i < 24 && !menu(); i++) {
    await sleep(50);
    check();
  }
  check();
  if (!menu() || typing())
    throw Error("Start did not take focus. I did not type.");
  await type(name);
  check();
  for (let i = 0; i < 20; i++) {
    await sleep(i === 0 ? 180 : 90);
    check();
    if (!search() || typing())
      throw Error("Windows Search lost focus. I stopped.");
    const hit = await result(name);
    check();
    if (!hit) continue;
    await click(hit, async () => {
      const next = await result(name);
      check();
      if (
        !search() ||
        typing() ||
        !next ||
        next.x !== hit.x ||
        next.y !== hit.y
      )
        throw Error("The Start result changed. I did not click.");
    });
    return;
  }
  throw Error(
    "Could not verify the " + name + " app in Windows Search. I did not click.",
  );
}
module.exports = { launchFromStart };

// For pointing only. Require an explicit direction, multiple complete labels,
// and a clear gap (coordinates are normalized to 0–1000). Never infer a click.
function directionOf(query) {
  return /^(leftmost|rightmost|topmost|bottommost) (.{2,})$/.exec(query);
}
function spatialMatch(query, lookup) {
  const request = directionOf(query);
  if (!request) return null;
  const [, direction, label] = request;
  const axis = /^(left|right)/.test(direction) ? "x" : "y";
  const sign = /^(left|top)/.test(direction) ? 1 : -1;
  const matches = lookup(label);
  if (
    matches.length < 2 ||
    !matches.every((item) => Number.isFinite(item[axis]))
  )
    return null;
  matches.sort((a, b) => sign * (a[axis] - b[axis]));
  return Math.abs(matches[0][axis] - matches[1][axis]) >= 12
    ? matches[0]
    : null;
}
module.exports = { spatialMatch, directionOf };

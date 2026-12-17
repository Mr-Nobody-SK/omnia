/* Line-by-Line LCS Diff Helper for Split Compare View */

export function computeLineDiff(leftText, rightText, maxLines = 3000) {
  const aAll = String(leftText || '').replace(/\r\n/g, '\n').split('\n');
  const bAll = String(rightText || '').replace(/\r\n/g, '\n').split('\n');
  const truncated = aAll.length > maxLines || bAll.length > maxLines;
  const a = aAll.slice(0, maxLines);
  const b = bAll.slice(0, maxLines);
  const n = a.length;
  const m = b.length;

  // Guard O(N*M) DP memory for very large line counts (> 1200x1200) using greedy lookahead sync
  if (n * m > 1_200_000) {
    const rows = [];
    let i = 0;
    let j = 0;
    let added = 0;
    let removed = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        rows.push({ type: 'same', leftNo: i + 1, rightNo: j + 1, leftLine: a[i], rightLine: b[j] });
        i++;
        j++;
      } else {
        let syncI = -1;
        let syncJ = -1;
        for (let k = 1; k <= 30; k++) {
          if (i + k < n && j < m && a[i + k] === b[j]) { syncI = i + k; syncJ = j; break; }
          if (j + k < m && i < n && a[i] === b[j + k]) { syncI = i; syncJ = j + k; break; }
        }
        if (syncI !== -1) {
          while (i < syncI) {
            rows.push({ type: 'del', leftNo: i + 1, rightNo: null, leftLine: a[i], rightLine: '' });
            removed++;
            i++;
          }
          while (j < syncJ) {
            rows.push({ type: 'add', leftNo: null, rightNo: j + 1, leftLine: '', rightLine: b[j] });
            added++;
            j++;
          }
        } else if (i < n && j < m) {
          rows.push({ type: 'mod', leftNo: i + 1, rightNo: j + 1, leftLine: a[i], rightLine: b[j] });
          added++;
          removed++;
          i++;
          j++;
        } else if (i < n) {
          rows.push({ type: 'del', leftNo: i + 1, rightNo: null, leftLine: a[i], rightLine: '' });
          removed++;
          i++;
        } else {
          rows.push({ type: 'add', leftNo: null, rightNo: j + 1, leftLine: '', rightLine: b[j] });
          added++;
          j++;
        }
      }
    }
    return { rows, added, removed, truncated };
  }

  // Exact LCS DP for files up to ~1100 lines each
  const dp = new Int32Array((n + 1) * (m + 1));
  const stride = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    const rowOff = i * stride;
    const nextOff = (i + 1) * stride;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[rowOff + j] = dp[nextOff + j + 1] + 1;
      } else {
        const down = dp[nextOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const rawOps = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rawOps.push({ type: 'same', leftNo: i + 1, rightNo: j + 1, leftLine: a[i], rightLine: b[j] });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      rawOps.push({ type: 'del', leftNo: i + 1, leftLine: a[i] });
      i++;
    } else {
      rawOps.push({ type: 'add', rightNo: j + 1, rightLine: b[j] });
      j++;
    }
  }
  while (i < n) {
    rawOps.push({ type: 'del', leftNo: i + 1, leftLine: a[i] });
    i++;
  }
  while (j < m) {
    rawOps.push({ type: 'add', rightNo: j + 1, rightLine: b[j] });
    j++;
  }

  // Pair adjacent del + add blocks side by side for clean visual comparison
  const rows = [];
  let added = 0;
  let removed = 0;
  let k = 0;
  while (k < rawOps.length) {
    if (rawOps[k].type === 'same') {
      rows.push(rawOps[k]);
      k++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (k < rawOps.length && rawOps[k].type === 'del') { dels.push(rawOps[k]); k++; }
    while (k < rawOps.length && rawOps[k].type === 'add') { adds.push(rawOps[k]); k++; }
    removed += dels.length;
    added += adds.length;
    const count = Math.max(dels.length, adds.length);
    for (let idx = 0; idx < count; idx++) {
      const d = dels[idx];
      const ad = adds[idx];
      if (d && ad) {
        rows.push({ type: 'mod', leftNo: d.leftNo, rightNo: ad.rightNo, leftLine: d.leftLine, rightLine: ad.rightLine });
      } else if (d) {
        rows.push({ type: 'del', leftNo: d.leftNo, rightNo: null, leftLine: d.leftLine, rightLine: '' });
      } else if (ad) {
        rows.push({ type: 'add', leftNo: null, rightNo: ad.rightNo, leftLine: '', rightLine: ad.rightLine });
      }
    }
  }
  return { rows, added, removed, truncated };
}

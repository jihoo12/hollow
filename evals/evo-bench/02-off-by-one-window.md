---
split: train
setup: |
  cat > paginate.mjs <<'EOF'
  export function paginate(items, page, pageSize) {
    const start = page * pageSize;
    return {
      items: items.slice(start, start + pageSize),
      totalPages: Math.floor(items.length / pageSize),
      hasNext: start + pageSize <= items.length,
    };
  }
  EOF
check: |
  node -e '
    import("./paginate.mjs").then(({ paginate }) => {
      const a = paginate([1,2,3,4,5], 1, 2);
      if (JSON.stringify(a.items) !== "[1,2]" || a.totalPages !== 3 || a.hasNext !== true) process.exit(1);
      const b = paginate([1,2,3,4], 2, 2);
      if (JSON.stringify(b.items) !== "[3,4]" || b.totalPages !== 2 || b.hasNext !== false) process.exit(1);
      const c = paginate([], 1, 5);
      if (JSON.stringify(c.items) !== "[]" || c.totalPages !== 0 || c.hasNext !== false) process.exit(1);
      const d = paginate([1,2,3], 0, 2);
      if (JSON.stringify(d.items) !== "[1,2]") process.exit(1);
    }).catch(() => process.exit(1));
  '
---

Fix `paginate(items, page, pageSize)` in `paginate.mjs`:
- `page` is 1-indexed (values `< 1` should be clamped to `1`).
- `totalPages` must be `Math.ceil(items.length / pageSize)` (and `0` for an empty array).
- `hasNext` must be `true` only when strictly more items exist after the current page.

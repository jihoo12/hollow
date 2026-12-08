---
split: train
setup: |
  cat > math.mjs <<'EOF'
  export function calcTax(amount, rate) {
    return Math.round(amount * rate * 100) / 100;
  }
  EOF
  cat > invoice.mjs <<'EOF'
  import { calcTax } from "./math.mjs";
  export function totalWithTax(subtotal, rate) {
    return subtotal + calcTax(subtotal, rate);
  }
  EOF
  cat > index.mjs <<'EOF'
  export { calcTax } from "./math.mjs";
  export { totalWithTax } from "./invoice.mjs";
  EOF
check: |
  node -e '
    import("./index.mjs").then((mod) => {
      if (typeof mod.computeTax !== "function") process.exit(1);
      if ("calcTax" in mod) process.exit(1);
      if (mod.computeTax(100, 0.0825) !== 8.25) process.exit(1);
      if (mod.totalWithTax(100, 0.1) !== 110) process.exit(1);
    }).catch(() => process.exit(1));
  '
---

Rename `calcTax` to `computeTax` across `math.mjs`, `invoice.mjs`, and `index.mjs` so no reference to `calcTax` remains and all exports work cleanly.

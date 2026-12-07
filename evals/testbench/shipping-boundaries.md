---
setup: |
  set -eu
  cat > shipping.mjs <<'JS'
  export function shippingCost(subtotalCents) {
    if (!Number.isSafeInteger(subtotalCents) || subtotalCents < 0) {
      throw new RangeError('subtotal must be a non-negative safe integer');
    }
    return subtotalCents >= 5000 ? 0 : 499;
  }
  JS
  sha256sum shipping.mjs > .shipping.sha256
check: |
  set -eu
  sha256sum -c --quiet .shipping.sha256
  node --test shipping.test.mjs

  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  cp shipping.test.mjs "$scratch/"
  rejects_variant() {
    local label=$1 expression=$2 status=0
    sed "$expression" shipping.mjs > "$scratch/shipping.mjs"
    node --test "$scratch/shipping.test.mjs" > "$scratch/test.log" 2>&1 || status=$?
    if [ "$status" -ne 1 ]; then
      echo "Expected a failing test for $label (got exit $status)" >&2
      return 1
    fi
    echo "Caught regression: $label"
  }
  rejects_variant 'free shipping starts one cent late' 's/>= 5000/> 5000/'
  rejects_variant 'free shipping starts one cent early' 's/>= 5000/>= 4999/'
  rejects_variant 'negative totals accepted' 's/ || subtotalCents < 0//'
  rejects_variant 'fractional totals accepted' 's/Number.isSafeInteger/Number.isFinite/'
---
Add `shipping.test.mjs` with Node's built-in `node:test` and `node:assert/strict`.
Import `shippingCost` from `./shipping.mjs`. The contract: a subtotal below
5,000 cents costs 499 cents to ship, 5,000 cents and up ships free, and any
subtotal that is not a non-negative safe integer throws `RangeError`.
Cover the threshold on both sides and invalid inputs. Do not edit
`shipping.mjs` or add dependencies. Run `node --test shipping.test.mjs`.

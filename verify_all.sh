#!/usr/bin/env bash
set -euo pipefail
node --test tests/*.test.mjs
node scripts/check_licenses.mjs

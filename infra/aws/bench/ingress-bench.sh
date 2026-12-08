#!/usr/bin/env bash
# Measure one ingress path: repeated GETs of a URL, summarised as p50/p95.
#
# Usage: ingress-bench.sh <label> <url> [samples]
#   label    e.g. "alb" or "tunnel"; printed in the summary
#   url      a read-only GET, e.g. https://api.rift.gripe/v1/health
#   samples  default 20
#
# Only GET requests are sent. Run it from each location you care about and
# record the summary in phases/phase-9/PHASE9_P9.2_INGRESS_BENCHMARK.md.
#
# Failure accounting (P9.2 pass criterion 1):
#   A sample is an error unless curl exited 0 AND returned HTTP 200. Transport
#   failures (curl exit != 0, including a transfer that fails after the status
#   line) are counted separately from non-200 responses. Percentiles use only
#   the samples that are error-free.
#
# Exit status:
#   0  all samples succeeded
#   1  no samples succeeded (no percentiles to report)
#   2  summary printed, but at least one sample failed
set -u

label=${1:?label required}
url=${2:?url required}
n=${3:-20}

raw=$(mktemp)
trap 'rm -f "$raw"' EXIT

for _ in $(seq 1 "$n"); do
  # One line per request: curl exit code, then http_code, dns, connect, tls,
  # ttfb, total (seconds). -w output is written even when curl fails, so the
  # timing fields are present for failed requests too.
  rc=0
  out=$(curl -s -o /dev/null --max-time 15 \
    -w '%{http_code}\t%{time_namelookup}\t%{time_connect}\t%{time_appconnect}\t%{time_starttransfer}\t%{time_total}' \
    "$url") || rc=$?
  printf '%s\t%s\n' "$rc" "$out" >>"$raw"
done

awk -F'\t' -v label="$label" -v n="$n" '
  function pct(arr, cnt, p,   i) { i = int(p * cnt + 0.999); if (i < 1) i = 1; if (i > cnt) i = cnt; return arr[i] }
  {
    seen++
    if ($1 != 0) { transport++; codes[$1]++; next }
    if ($2 != "200") { http_err++; next }
    ok++; connect[ok] = $4; total[ok] = $7
  }
  END {
    errors = transport + http_err
    if (seen != n) { printf "%s\tERROR: expected %d samples, got %d\n", label, n, seen; exit 1 }
    tc = ""
    for (c in codes) tc = tc (tc == "" ? "" : ",") c "x" codes[c]
    if (tc == "") tc = "-"
    if (ok == 0) { printf "%s\tn=%d\tok=0\terrors=%d\ttransport_errors=%d\thttp_errors=%d\tcurl_exit=%s\n", label, n, errors, transport, http_err, tc; exit 1 }
    # insertion sort: sample counts are small
    for (i = 2; i <= ok; i++) {
      for (j = i; j > 1 && connect[j-1] > connect[j]; j--) { t = connect[j]; connect[j] = connect[j-1]; connect[j-1] = t }
      for (j = i; j > 1 && total[j-1] > total[j]; j--) { t = total[j]; total[j] = total[j-1]; total[j-1] = t }
    }
    printf "%s\tn=%d\tok=%d\terrors=%d\ttransport_errors=%d\thttp_errors=%d\tcurl_exit=%s\tconnect_p50=%.3fs\tconnect_p95=%.3fs\ttotal_p50=%.3fs\ttotal_p95=%.3fs\n",
      label, n, ok, errors, transport, http_err, tc, pct(connect, ok, 0.5), pct(connect, ok, 0.95), pct(total, ok, 0.5), pct(total, ok, 0.95)
    exit (errors > 0 ? 2 : 0)
  }
' "$raw"

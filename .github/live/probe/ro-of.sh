#!/bin/sh
# ro-of.sh LABEL PATH: prints LABEL_RO when the mount that covers PATH (the longest mount point that is PATH or
# a parent of it) is read-only, else LABEL_WRITABLE. Reads the mount table only: never writes to PATH.
awk -v l="$1" -v p="$2" '{
  m = $5
  if ((m == "/" || p == m || index(p, m "/") == 1) && length(m) >= b) { b = length(m); r = ($6 ~ /(^|,)ro(,|$)/) }
} END { print l (r ? "_RO" : "_WRITABLE") }' /proc/self/mountinfo

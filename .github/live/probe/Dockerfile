# Stands in for the node image in tests/unit/container-proc-live.test.ts: reports what the container may change.
FROM alpine:3.20
COPY probe.sh /probe.sh
COPY ro-of.sh /ro-of.sh
RUN chmod 755 /probe.sh /ro-of.sh
ENTRYPOINT ["/probe.sh"]

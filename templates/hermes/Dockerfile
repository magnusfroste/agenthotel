FROM nousresearch/hermes-agent:latest

USER root

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    python3 python3-pip python3-venv \
    git ripgrep sudo curl tmux \
    && rm -rf /var/lib/apt/lists/*

# Idle CPU: two gateway threads poll the disk every 0.5 s for as long as the
# gateway runs, whether anyone is watching or not — the change watcher (skins,
# sessions, cron, skills… pushed live to an open Webapp or Desktop) and the Bot
# Desktop lease watcher (even with no screen). Measured 2026-12-13 on Hermes
# v1.0.2: 7–11 % of a core per idle guest, 35–60 % of it these two threads;
# polling every 2 s took magnuso from 6.5 % to 4.9 %. A change in an open
# Webapp now shows up to 2 s later. Each edit is made only when its line is
# found exactly once, so an upstream rename leaves Hermes as Nous ships it and
# the build goes on.
ARG HERMES_IDLE_POLL_S=2.0
RUN set -e; d=/opt/hermes/tui_gateway; \
    f=$d/change_watcher.py; \
    if [ "$(grep -c '^            time.sleep(0.5)$' $f 2>/dev/null)" = 1 ]; then \
      sed -i "s/^            time.sleep(0.5)$/            time.sleep(${HERMES_IDLE_POLL_S})/" $f; echo "idle poll: change watcher ${HERMES_IDLE_POLL_S}s"; \
    else echo "idle poll: change watcher line not found, left as shipped"; fi; \
    f=$d/methods_display_watch.py; \
    if [ "$(grep -c '^_LEASE_POLL_S = 0.5$' $f 2>/dev/null)" = 1 ]; then \
      sed -i "s/^_LEASE_POLL_S = 0.5$/_LEASE_POLL_S = ${HERMES_IDLE_POLL_S}/" $f; echo "idle poll: lease watcher ${HERMES_IDLE_POLL_S}s"; \
    else echo "idle poll: lease watcher line not found, left as shipped"; fi; \
    /opt/hermes/.venv/bin/python -m py_compile $d/change_watcher.py $d/methods_display_watch.py 2>/dev/null || true

ENV PLAYWRIGHT_BROWSERS_PATH=/usr/bin
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium

RUN mkdir -p /data /config
VOLUME ["/data", "/config"]

EXPOSE 9119

CMD ["gateway", "run"]

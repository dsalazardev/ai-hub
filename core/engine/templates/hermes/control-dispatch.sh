#!/bin/sh
# ai-hub-managed: control-dispatch.sh v=1
# ai-hub control dispatch (issue-driven-orchestration). Lo instala `ai-hub control enroll --yes` en
# <HERMES_HOME del perfil>/scripts/ solo si el proyecto activó el despacho (control.dispatch.enabled), y lo ejecuta
# un cron de Hermes sin agente:
#   hermes -p <perfil> cron create "every 15m" --name <job> --no-agent --script <este script> --deliver discord
# Su stdout es como mucho UN mensaje de Discord (caída, aislamiento, bloqueo, aclaración o petición), o nada.
# Determinista y sin LLM: solo ejecuta `ai-hub control dispatch`. Nunca hace push ni abre un cambio: la entrega es el
# proceso aparte `ai-hub delivery open`, que el despachador invoca tras un cierre aceptado.
# Sin credenciales: el token lo lee `ai-hub` de .ai-hub/.env dentro de su propio proceso.
# Este archivo lo gestiona AI-Hub: `enroll --yes` lo sustituye (con copia) cuando hay una versión nueva.
# Si quieres mantener tu propia versión, quita la línea `ai-hub-managed` y enroll no la tocará.
set -eu
REPO='__AI_HUB_REPO__'
MARK='__AI_HUB_MARK__'
if [ ! -d "$REPO" ] || { [ ! -e "$REPO/node_modules/.bin/ai-hub" ] && ! command -v ai-hub >/dev/null 2>&1; }; then
  if [ ! -e "$MARK" ]; then
    : > "$MARK" 2>/dev/null || true
    echo "[ai-hub] El despacho de __AI_HUB_JOB__ no encuentra su proyecto con AI-Hub en $REPO; no volverá a avisar."
    echo "Si el proyecto ya no existe, retira el job: hermes -p __AI_HUB_PROFILE__ cron pause __AI_HUB_JOB__ y después hermes -p __AI_HUB_PROFILE__ cron remove __AI_HUB_JOB__ (borrado sin verificar en Hermes)."
  fi
  exit 0
fi
rm -f "$MARK" 2>/dev/null || true
cd "$REPO"
exec npx --no-install ai-hub control dispatch

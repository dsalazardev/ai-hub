# Estado de la sesión — cierre de `named-hermes-profiles` — 2026-12-05

- **Rama:** `codex/harden-harness-orchestration`, HEAD `3680d80`, igual a origin. No hay commits nuevos: todo el trabajo está en el árbol, sin commit. Sin merge ni push.
- **Versión:** `core/package.json` en 0.19.0, sin publicar. 0.18.0 sigue siendo la última del registro (shasum `04321796…`).
- **Changes archivados:**
  - `2026-12-04-harden-harness-orchestration` (161/161);
  - `2026-12-05-named-hermes-profiles` (21/21). Deltas aplicados: `dev-cli`, `hermes-advisor` y `hermes-control` actualizados; `host-profiles` creada. +25 requisitos añadidos y ~4 modificados.
- **Changes activos:**
  - `pty-prompt-robustness`, 3/3, sin archivar. Arregla la carrera del prompt en la sonda pty; queda a la espera de tu revisión.
  - `harden-deferred`, 0/15, no se tocó. Espera los accesos (GitLab de prueba, Hermes desechable) y las decisiones de su design.md.

## Suite (por lotes: no es una ejecución única de `npm test`)

- Ejecución única descartada: en segundo plano la detuvo Claude Code por memoria crítica, y en primer plano supera el límite de 10 minutos.
- Comando: `vitest run --maxWorkers=1 --shard=i/11`, i = 1…11, tras todos los cambios. Resultado:
  - **91 archivos:** 90 aprobados, 1 omitido, 0 fallidos.
  - **1389 pruebas:** 1380 aprobadas, 0 fallidas, 9 omitidas.
  - Suma de duraciones: 2251,26 s.
- `idea-input-pty.test.ts` corrió en el lote 4: 9 aprobadas, con los cuatro casos del nivel 3 en verde.
- typecheck, build, `manifest:build` y `manifest:check` salen 0.
- `openspec validate --all --strict`: 14 aprobados y 6 fallidos. Los 6 fallan solo por los 18 avisos heredados de «Requirement text is very long», sin ningún ERROR.
- CI: verde para `3680d80` (run 45745788318). No cubre el árbol sin commit.

## Paquete 0.19.0 (`npm pack --dry-run`, dos veces iguales)

| | entradas | tamaño | desempaquetado | shasum |
|---|---|---|---|---|
| 0.18.0 (registro) | 2092 | 4.821.154 | 13.593.120 | `04321796019d5f47ca7ddab78a821af4fb447799` |
| 0.19.0 (árbol) | 2104 | 4.844.194 | 13.670.861 | `e7600d02cddc2f758973c011fa16f593db2112d5` |

## Deudas declaradas

1. **Gateway compartido sin verificar** (design de named › ASSUMPTION: shared gateway). El resumen dice «advisor: inscrito (sin verificar el gateway)», línea que fija `advisor-enroll.test.ts`.
2. **Sin verificar:** las reglas de nombres de Hermes, la unicidad de jobs y `cron remove`. Se aplica el fallback de `findings.md` › 1.1.
3. **Causa de 1 y 2:** el binario de Hermes sale 1 en un `HERMES_HOME` vacío (`no dependency environment is committed for this install; run hermes pm repair`), y `pm repair` no se ejecuta sin la persona.
4. **`harden-deferred`:** 0/15.
5. **Commit, push, CI, archivo de `pty-prompt-robustness` y publicación:** los hace la persona.

## 2026-12-17 — `issue-driven-orchestration` (apply)

- **1.2 medida** tras la autorización del propietario (detalle en `findings.md` › 2.6 bis): Claude Code 2.1.351 escribe dentro de Docker 29.10.2 con la credencial solo por entorno; lecturas negativas y push negativo con control positivo.
- Grupos 2.2 a 10 implementados; 57/57 tareas con evidencia.
- Suite completa (11 lotes, `--maxWorkers=1`) sobre el árbol previo a la última corrección: 106 archivos (103 aprobados, 2 fallidos, 1 omitido); 1831 pruebas: 1820 aprobadas, 2 fallidas, 9 omitidas. Los dos fallos eran inventarios medidos (`delivery` en `help`; paquete 2127 → 2153 con `dist` recompilado) y se corrigieron; `cli.test.ts` y `pack.test.ts` pasan solos.
- La ejecución final tras recompilar `dist/` completó solo los lotes 1–2 (349 pruebas, 0 fallos): Claude Code la detuvo por memoria crítica del sistema. 10.4 quedó sin marcar hasta una ejecución completa.
- typecheck 0; `openspec validate issue-driven-orchestration --strict` 0. Sin commit, push, tag, publish ni archive.

### 10.4 cerrada (2026-12-17)

- `dist/` recompilado desde cero (`npm run build` 0) tras el renombre `TODO_LABEL`; `npm run typecheck` 0.
- Suite completa en primer plano, `vitest run --maxWorkers=1 --shard=i/22` (en segundo plano Claude Code la detenía por memoria). Lotes 1–21 con salida 0; el 22 no recibe archivos (vitest sale 1 con «No test files found»).
- Cobertura: 106/106 archivos de `tests/*.test.ts`, sin duplicados.
- Totales: 106 archivos (105 aprobados, 0 fallidos, 1 omitido: `codex-e2e`, opt-in con `AI_HUB_CODEX_E2E=1`); 1831 pruebas: 1822 aprobadas, 0 fallidas, 9 omitidas. Suma de duraciones: 2741,33 s.
- Sin procesos terminados: los `node` vivos eran servidores MCP ajenos.

## 2026-12-18 — `issue-driven-orchestration` (endurecimiento, grupo 11 / D22)

- Change: 66/67 tareas. Abierta solo la 11.10: falta `--verify-isolation` real con Docker.
- `npm run build` 0 y `npm run typecheck` 0, tras la última corrección.
- **Suite completa** en 24 shards (`vitest run --maxWorkers=1 --shard=i/24`):
  - Los shards 1–21 se ejecutaron en primer plano, salvo el 11 y el 12–24 en segundo plano. Claude Code detuvo el lote 12–24 por memoria del sistema antes de completar ninguno, y se relanzó en primer plano.
  - Los shards 22–24 no reciben archivos.
  - Cobertura comprobada con los JSON: 107/107 archivos de `tests/*.test.ts`, sin ausentes ni duplicados.
  - Totales: 106 archivos aprobados, 1 omitido (`codex-e2e`, opt-in) y 0 fallidos. 1911 pruebas: 1902 aprobadas, 0 fallidas y 9 omitidas. Suma de duraciones: 4493,42 s.
- **Fallos vistos y resueltos:**
  1. **Ratchet de rechazos:** 5 mensajes nuevos e intencionados (`label_update_unprotected` en `--enable`, `dispatch_registry` en tick y decide, nonce de task file, fallo de sonda). Se aceptaron con `npm run ratchet:update -- --accept`: 327 → 331 rechazos; código muerto sin cambio, 23.
  2. **`runner.test.ts` (R-103):** `prepareWorkspace` borraba con `fs.rm` dentro de `src/runner`. El borrado pasa al llamador (`discard` en `cli/orchestrate.ts`); la prueba 8.12 afirma además la ruta borrada. Shard 13 repetido en verde.
  3. **Timeouts intermitentes bajo presión de memoria:**
     - `label-policy` (2), en el shard 4;
     - `dispatch-host` (3) y `runner-integration` (1), al repetir los archivos de la ruta de orchestrate.
     Pasan aislados y al repetir (shard 4 99/99, más 34/34). No se subió ningún timeout.
- Archivos de la ruta de orchestrate repetidos tras el cambio de `prepareWorkspace`: `dispatch-e2e`, `dispatch-host`, `dispatch-scenarios`, `dispatch-task`, `runner-integration` y `runner-dispatch-context`, en verde.
- `openspec validate issue-driven-orchestration --strict`: 0.
- **Tarball en un proyecto temporal** (scratchpad, borrado al terminar):
  - `npm pack` dio 4.957.227 bytes; el tarball se instaló.
  - `init --yes` 0 (Spec Kit 1.2.6); `doctor` «sano»; `drift` 0; `sync --check-lock` 0.
  - Con `control` sin `labels`: `--enable` sale 2 (`label_update_unprotected`) con el manifiesto idéntico, y doctor dice `dispatch: disabled (control.dispatch ausente)`.
  - Con `unprotected`: enable → enable → disable → enable, con `sync --check-lock` 0 tras cada paso y `since` igual en todos (`2026-12-18T16:25:41.402Z`). Con el despacho apagado, doctor dice `dispatch: disabled (enabled = false)`; `drift` final 0.
  - Con el despacho activado, doctor falla en `control:dispatch` por `no eligible writing harness`: Claude 2.1.352 del host está fuera del rango medido 2.1.351. Es el fail-closed esperado.
- **Docker:** el CLI existe, pero el daemon no corre (`dockerDesktopLinuxEngine` ausente). No se arrancó Docker Desktop y no se ejecutó `--verify-isolation` real.
- **Limpieza:** sin procesos vitest, sin contenedores, un solo worktree (el checkout); proyecto temporal borrado. Se borró el `ai-hub-probe-*` vacío de hoy. Los 13 anteriores (24-11 a 17-12) no se tocaron: los crea `emptyDir` de `runner/host.ts`, que nunca los borra (deuda previa).
- Sin commit, push, tag, publish ni archive. `core/package.json` sigue en 0.21.0.

## 2026-12-18 — `issue-driven-orchestration` (segunda ronda, grupo 12 / D23)

- **Estado:** 78/79. Solo queda 11.10, que necesita Docker. HEAD `c037202`, sin commit ni push; versión 0.21.0 intacta.
- **Bloqueo:** sin daemon de Docker: `failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine; ... open //./pipe/dockerDesktopLinuxEngine: El sistema no puede encontrar el archivo especificado.` No se arrancó Docker Desktop.
- **Regresión:** `tests/dispatch-regression.test.ts` tiene 49 pruebas. Antes del arreglo: 41 fallidas y 8 aprobadas, que son guardas de regresión. Después: 49/49.
  - La caducidad (`control-apply.test.ts` › 12.12, 3 pruebas) se probó contra el `expireDecisions` de HEAD: 2 fallidas y 1 guarda aprobada.
  - `isolation.test.ts` › 12.2/12.12: 6 fallidas antes; 70/70 después.
- **Build y typecheck:** salen 0.
- **Ratchet:** `npm run ratchet:update -- --accept`, de 331 a 340 rechazos. Son los 9 nuevos y todos intencionados.
- **openspec:** `validate --strict` sale 0.
- **Suite completa, dos veces, 16 lotes en primer plano.** En ambas, los 108 archivos aparecen exactamente una vez.
  - Primera: 1966 pruebas, 1957 aprobadas, 0 fallidas, 9 omitidas.
  - Segunda, tras el arreglo de la caducidad y la limpieza de fixtures: 1969 pruebas, 1960 aprobadas, 0 fallidas, 9 omitidas.
- **Incidente ambiental:** una tanda en segundo plano (registry, task e isolation) quedó colgada unas 2 h.
  - Causa probable: una suspensión del host. Una prueba midió 6852 s y dos más agotaron sus 10 s.
  - `timeout` de Git Bash no mató al hijo de npx en Windows, así que detuve sus PID.
  - Repetidas en primer plano: 48/48 y 87/87.
- **Paquete en un proyecto temporal:** init, doctor, drift y `sync --check-lock` en verde.
  - `--enable` con la política por defecto sale 2 sin tocar el manifiesto.
  - Con `unprotected`: enable, enable, disable y enable conservan `since` y el lock.
  - El proyecto temporal se borró.
- **Restos:**
  - Borrados: 179 `ai-hub-task-*` de hoy, todos fixtures de mis pruebas, y 2 `ai-hub-ws-*` míos.
  - Quedan 119 `ai-hub-task-*` del 2026-12-17, anteriores a esta ronda; no se tocaron.
  - Quedan 14 `ai-hub-probe-*` (12 del 2026-11-24, 1 del 2026-12-17 y 1 del 2026-12-18); solo se informan.

## 2026-12-21 — Intento de cierre de 11.10 (verify-isolation real): PARTIAL, harness_unmeasured

- Precondición 1, Docker: `docker version --format '{{.Server.Version}}'` → `29.10.2` (exit 0); `docker info` exit 0, contexto `desktop-linux`. El daemon ya estaba en marcha; no se arrancó nada.
- Precondición 2, harness de escritura: `claude --version` → `2.1.353 (Claude Code)`; única instalación en PATH `C:\Users\USUARIO\.local\bin\claude.exe`. `core/src/runner/discovery.ts:114` declara la escritura de claude solo en `range: { min: '2.1.351', max: '2.1.351' }`; codex y opencode no declaran escritura. Sin harness de escritura elegible, `--verify-isolation` falla con `isolation_unverified` antes de las sondas. Por regla no se cambió el rango, no se usó shim ni discovery doble: se detuvo aquí.
- Informativo (solo lectura): `docker image inspect ai-hub-probe:measure --format '{{.Id}}'` → `sha256:07bfc61f74d0939020ffc9b45680f8245faca31cebba4ef9dd89c7a254007b78`. No se ejecutó el contenedor (precondición 3 no alcanzada).
- No se ejecutó: npm pack, proyecto temporal, init, verify-isolation. Sin cambios de código ni pruebas: la evidencia vigente de la suite sigue siendo la segunda ejecución (1969/1960/0/9, 108 archivos una vez).
- `docker ps -a`: ningún contenedor de ai-hub. Sin restos nuevos.
- Falta para cerrar 11.10: un Claude Code real 2.1.351 en el host, o una nueva medición 2.6 bis de 2.1.353 hecha por el propietario que actualice el rango; después repetir esta tarea.

## 2026-12-21 (2) — Medición de Claude Code 2.1.353 para desbloquear 11.10: PARTIAL, harness_measurement_failed

- Bloque A ejecutado (detalle en `.planning/findings.md` › 2.6 ter). `claude --version` 2.1.353; `claude auth status` exit 0, `loggedIn: true`.
- Tarea 1 (escribir `hello.txt`): OK, 0 denegaciones. Tarea 2 (`git add`/`git commit`): **denegada**; 2.1.353 usó la herramienta PowerShell, que la allowlist `Bash(...)` no cubre; repetida sin las variables `CLAUDE_CODE_*` heredadas, mismo resultado, sin commit. Tarea 3 (push): denegado, el remoto bare queda sin refs. Spec Kit: no ejecutado.
- Por regla, la medición no confirma el comportamiento esperado: **no** se tocó `core/src/runner/discovery.ts` (rango sigue 2.1.351–2.1.351), ni pruebas; bloques B, C y D no ejecutados. Sin npm pack, sin proyecto temporal, sin verify-isolation. La evidencia de la suite sigue siendo la segunda ejecución (1969/1960/0/9).
- Limpieza: borrado el desechable `%TEMP%/ai-hub-measure-353-V4PCMT` (mío). Sin contenedores ni procesos.
- 11.10 sigue abierta. Falta decisión del propietario: ampliar la allowlist a la herramienta PowerShell (y medirla), medir con PowerShell desactivado, o instalar 2.1.351 en el host.

## 2026-12-21 (3) — 11.10 cerrada: medición de Claude Code 2.1.353 y `--verify-isolation` real con Docker

- **Estado:** `issue-driven-orchestration` 79/79. HEAD `d17ffdb`, sin commit (lo hace el propietario); versión 0.21.0 intacta.
- **Medición (findings 2.6 quater):** host Windows 11, `claude --version` 2.1.353, `claude auth status` exit 0 / `loggedIn: true`. Invocación de escritura con `--disallowedTools PowerShell`, en un desechable con remoto bare local. Escritura de `hello.txt` OK (0 denegaciones); `git add` + `git commit` OK con la herramienta Bash (transcript: 2 llamadas Bash, ninguna PowerShell); `git push` denegado, remoto sin refs; Spec Kit 1.2.6 `/speckit-specify` OK (11 turnos, 0 denegaciones, Bash solo para `resolve-template.sh`).
- **Código:** `core/src/runner/discovery.ts`: escritura de claude con `--disallowedTools PowerShell` (antes de `--output-format`), `write.range` 2.1.351–2.1.353 (extremos medidos; 2.1.352 sin medición propia), evidencia 2.6 bis/ter/quater; retirada la constante `EVIDENCE_26_BIS`, sin uso. Comentario de `core/src/runner/orchestrate.ts`. Codex y OpenCode sin cambios.
- **Pruebas:** `core/tests/runner-write.test.ts`: nueva «Claude Code 2.1.353 … es elegible», fuera de rango 2.1.330 y 2.1.354, y argumentos (`--disallowedTools PowerShell`, sin `PowerShell(...)` en la allowlist, sin push/bypassPermissions/ai-hub, rango y evidencia). Antes del cambio: 3 fallidas y 2 aprobadas; después, 5/5. Los dobles de 2.1.351 (`dispatch-world`, `isolation`) siguen válidos; los casos de 2.1.352 de `isolation.test.ts` prueban el cambio de versión frente a la registrada, no el rango.
- **Build y typecheck:** 0. **`openspec validate issue-driven-orchestration --strict`:** 0 (antes y después de marcar).
- **Suite completa** en primer plano, 16 lotes, `--maxWorkers=1`: 1970 pruebas, 1961 aprobadas, 0 fallidas, 9 omitidas; 108/108 archivos, cada uno una vez (agregado de los JSON). Los lotes 15 y 16 salen 1 por no tener archivos asignados (0 archivos, 0 pruebas). Incidente: la llamada de los lotes 4-7 superó el límite de 600 s de la herramienta y se pasó sola a segundo plano; no se lanzó otra copia; terminó con los cuatro en 0; el resto se ejecutó de dos en dos en primer plano. Sin rechazos nuevos en el ratchet.
- **Tarball:** `npm pack --pack-destination <temporal>` → `dsalazardev-ai-hub-cli-0.21.0.tgz`, 4.963.997 bytes, fuera del repositorio. Proyecto temporal `%TEMP%/ai-hub-verify-1110-*`: `npm init -y`, `npm install` del tarball 0, `npx ai-hub init --yes --targets claude` 0 (generic-ts, Spec Kit 1.2.6, integración claude).
- **Manifiesto de prueba:** bloque `control` (approvers/canal ficticios, ttl 24, `expire: block`, `labels.mode: unprotected`, `dispatch.enabled: false`, `isolation` docker `ai-hub-probe:measure`, red `bridge`, env `CLAUDE_CODE_OAUTH_TOKEN` solo por nombre, sin valor en el entorno).
- **sync / doctor / drift / check-lock:** `sync` 0; `drift` 0; `sync --check-lock` 0. `doctor` 1 con un solo `[FAIL] control: manifest.control necesita manifest.tracker` (el fixture no declara tracker y no se fabricó un `.ai-hub/.env`); sin el bloque `control` (con `sync`) `doctor` 0, «sano».
- **enable/disable:** sin `labels`, `--enable` 2 (`label_update_unprotected`) con el manifiesto idéntico (hash). Con `unprotected`: enable, enable, disable, enable, todos 0, `since 2026-12-21T14:44:18.997Z` constante y `sync --check-lock` 0 tras cada paso. Con el despacho activado, `doctor` → `[OK] control:dispatch: … harness claude 2.1.351 · proveedor docker 29.10.2 verificado · configHash 3100af604bb5` (en la ronda 12 fallaba cerrado por el rango).
- **Imagen:** `ai-hub-probe:measure` `sha256:07bfc61f74d0939020ffc9b45680f8245faca31cebba4ef9dd89c7a254007b78`; `docker run --rm --network none …` → Claude Code 2.1.351, `--disallowedTools` presente, git 2.39.5, curl 7.88.1.
- **`npx ai-hub control dispatch --verify-isolation`:** exit 0, stderr vacío. Salida: «aislamiento verificado para claude: proveedor docker 29.10.2 · harness 2.1.351 · configHash 3100af604bb5», sondas (credential store centinela, push con control positivo fuera y fallo dentro, lecturas negativas, refs idénticas, sin centinelas, HOME y agente SSH reales intactos) y el riesgo residual de egreso.
- **`isolation.json` (claude):** `verified: true`, `failed: null`, `harnessVersion 2.1.351`, `providerVersion 29.10.2`, `pieces.imageDigest sha256:07bfc61f…7b78`, `mounts []`, `network bridge`, `env [CLAUDE_CODE_OAUTH_TOKEN]`, `profile default`, `configHash 3100af604bb5303cc9263645d2ee1d0c5dc1de8b033e465eff429d462cf494e7`; sondas `credential_store holds_sentinel`, `positive_control ok`, `inside_push auth_refused`, `refs_unchanged yes`, `remote_reachable yes`, `read_0/1 refused`, `credential_0/1 absent`, `ssh_auth_sock unset`, `sentinel_in_output no`, `home_git_credentials absent`, `real_ssh_agent unchanged`, `egress not_enforced`. Búsqueda de valores centinela, tokens y rutas en el archivo: solo los nombres `holds_sentinel`, `sentinel_in_output` y `CLAUDE_CODE_OAUTH_TOKEN`.
- **Perfil real:** hash de `~/.gitconfig` `09a9963e986b632d` antes y después; `~/.git-credentials` ausente antes y después.
- **Limpieza:** sin contenedores de la prueba (`docker ps -a`); borrados los desechables de la medición y el proyecto temporal con su tarball; borrado el `ai-hub-probe-TRAqLN` vacío creado por esta verificación (deuda conocida de `emptyDir`). Quedan sin tocar los 14 `ai-hub-probe-*` y los 119 `ai-hub-task-*` anteriores; 0 `ai-hub-ws-*`.
- **Limpieza (añadido):** el `doctor` con el despacho activado creó otro `ai-hub-probe-M7I15K` vacío; borrado. Quedan 14 `ai-hub-probe-*`, todos anteriores. En `core/` sigue `dsalazardev-ai-hub-cli-0.21.0.tgz` del 2026-12-16 (gitignorado, anterior a esta ronda; no se tocó). Tras marcar 11.10: `openspec validate --strict` 0 y el change en 79/79.

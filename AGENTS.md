# AGENTS.md — AI Hub: fábrica de software multi-proyecto

> **Fuente única de verdad operativa del repositorio.**
> Todo agente debe leerlo completo antes de ejecutar comandos, editar archivos o abrir una sesión.
> Identificadores, comandos y rutas en inglés; explicaciones en español.
> **Autor de la plataforma:** Daner Alejandro Salazar Colorado.

---

## 1. Precedencia normativa

| Nivel | Fuente | Uso |
|---|---|---|
| 1 | Instrucción explícita del usuario en la sesión | Manda sobre todo salvo secretos o seguridad |
| 2 | `AGENTS.md` (este archivo) | Contrato operativo |
| 3 | `manifest.yaml` | Configuración del proyecto: preset, stack, comandos, paths, targets, policy |
| 4 | `core/engine/engine.yaml` | Invariantes del motor: 8 roles, 17 comandos, 7 etiquetas |
| 5 | `rules/core.md`, `orchestrator/`, `README.md` | Convenciones y material descriptivo |

Si dos fuentes discrepan, se aplica el nivel superior, se registra el conflicto en `.planning/findings.md` y no se resuelve en silencio.

---

## 2. Arquitectura del motor

`ai-hub` es una DevTool universal, no un arnés de un proyecto concreto. Se compone de tres capas:

| Capa | Ruta | Contenido | Editable por el proyecto |
|---|---|---|---|
| Motor | `core/src/`, `core/engine/`, `core/agents/`, `core/skills/shared/` | Rutas, CLI, sync, guardias, memoria, 17 skills Spec Kit | No |
| Preset | `core/presets/<id>/` | Detección, stack, comandos, reglas, agentes y skills de dominio | No (se elige) |
| Proyecto | `.ai-hub/`, `manifest.yaml`, `.ai-hubrc.json` | Copia del preset, overrides, targets y política | Sí |

El motor no contiene nombres de lenguajes, frameworks, empresas ni módulos. Esa información vive en los presets y en `.ai-hub/`.

### Componentes

| Componente | Responsabilidad |
|---|---|
| `ai-hub init` / `install` | Detectar el repo, elegir preset, imprimir plan y materializar `.ai-hub/` |
| `ai-hub sync` / `drift` | Proyectar reglas, agentes y skills a Claude, OpenCode, Pi, Cursor y Copilot |
| `ai-hub doctor` | Validar motor, preset, manifiesto, targets, hooks y deriva |
| `ai-hub check` | Alias de `doctor`; no ejecuta `drift` |
| `harness/guards` | `runPreflight` puro: danger, trunk, branch y ship |
| `harness/worktree` | Reaper conservador de worktrees |
| `harness/memory` | `.planning/state.json` y ledger JSONL |
| `hermes-control` | Plano de control: el lado del arnés vive aquí (`ai-hub control tick/decide/ingest/apply/expire/enroll`); el runtime de Hermes y Discord es externo y opcional |
| `control dispatch` | Despachador determinista y opt-in (`control.dispatch.enabled`): reclama issues, pide cada ejecución, lanza el runner tras la concesión dentro de un proveedor de aislamiento verificado y evalúa el cierre; sin LLM, una acción por invocación |
| `delivery open` | Entrega: único camino de push (sin forzar) y de la petición de cambio en draft |

### Dos ambientes, una frontera

Este repositorio es el **ambiente de desarrollo**. Un repositorio consumidor es el **ambiente de instalación**. Las carpetas se parecen; el contrato no.

| | Ambiente de desarrollo (este repo) | Ambiente de instalación (consumidor) |
|---|---|---|
| Naturaleza | Taller: compila, prueba y publica el motor | Fábrica instalada: opera el producto |
| `.ai-hub/` | No existe | **Obligatoria**, siempre |
| Metodología | La del mantenedor: OpenSpec | Spec Kit, única de runtime |
| `openspec/`, `.planning/`, `.github/` | Artefactos del taller; gitignoreados | No existen, salvo `.github/workflows` |
| Estado de trabajo | `.planning/` | `.ai-hub/work/` (versionado), `.ai-hub/lessons.md` (versionado), `.ai-hub/runs/` (ignorado, con retención) |
| `.claude/`, `.opencode/`, `.pi/`, `.codex/` | Herramientas del taller, con lo que el mantenedor necesite | Salida generada por `sync`, sólo en los `targets` elegidos |
| `sync`, `install`, `upgrade` | Se niegan a escribir sin `--force` | Escriben los destinos del consumidor |
| `drift`, `sync --check-lock` | No aplican: no hay destinos que comparar | Deben estar en verde |

**Reglas:**

1. `runSync` aborta si `root` es el checkout del motor (`core/package.json` + `core/src/paths.ts`). `--force` existe sólo para dogfooding deliberado.
2. El gate de artefactos legacy escanea el catálogo publicado (`core/presets`, `core/skills`, `core/agents`) en el motor, y todos los destinos en el consumidor. Nunca el taller.
3. `.ai-hub/` es obligatoria en la instalación; los destinos de agente son opcionales y se eligen con `targets`.
4. El catálogo publicado no puede describir un flujo SDD paralelo ni depender de `openspec`.
5. Lo que el mantenedor use para desarrollar —OpenSpec, `.planning/`, `.github/`— no viaja en el paquete ni se proyecta al consumidor.

El consumidor no es un usuario local: es una **fábrica de software autónoma**, operable en remoto —incluso desde un dispositivo móvil— sobre un host con el arnés instalado. De ahí que la instalación tenga que ser reproducible por `npx`/`pnpm`, sin pasos manuales ni estado oculto en el checkout.

---

## 3. Metodología activa: Spec Kit

**Spec Kit es la única metodología de runtime.** Son 17 comandos en 3 carriles:

| Carril | Comandos | Artefactos |
|---|---|---|
| Assessment (5) | `/speckit-assess-intake`, `-research`, `-define`, `-shape`, `-decide` | `.specify/assessments/<slug>/*.md` |
| Feature SDD (9) | `/speckit.constitution`, `specify`, `clarify`, `plan`, `checklist`, `tasks`, `analyze`, `implement`, `converge` | `.specify/memory/constitution.md`, `specs/<feature>/*.md` |
| Bug Fix (3) | `/speckit-bug-assess`, `bug-fix`, `bug-test` | `.specify/bugs/<slug>/*.md` |

Salidas terminales: **GO / KILL / NEEDS_CLARIFICATION**, **CONVERGED / NEEDS_WORK**, **VERIFIED / PARTIAL / FAILED**.

**Spec Kit ejecuta los 17 comandos; AI-Hub no posee sus cuerpos.** En el consumidor, `ai-hub init` y `ai-hub install` instalan `specify-cli` resolviendo el rango soportado declarado por el paquete (`supported` es la única fuente de versión: toda resolución toma la última estable dentro del rango, sin pin exacto ni fecha de resolución; `bug` y `assess` fijas a 1.0.1) con `uvx`, nunca con `uv tool install`, en la raíz junto a `.ai-hub/`. Spec Kit posee `.specify/**`, `specs/**` y sus comandos en `.claude/skills`, `.opencode/commands`, `.pi/prompts` y `.cursor/skills`; `sync` no escribe ni borra esas rutas. **Copilot no recibe Spec Kit**: recibe agentes, reglas y la regla de enlace, y sus comandos se ejecutan en otro destino o por la CLI.

**Notación canónica:** `engine.yaml` identifica cada comando con su id de Spec Kit en notación con punto (`speckit.plan`, `speckit.assess.intake`, `speckit.bug.fix`). La invocación se deriva con el separador del destino: `/speckit-bug-assess` en Claude y Cursor, `/speckit.bug.assess` en OpenCode y Pi. La regla generada `ai-hub-speckit` proyecta en cada destino el rol de cada comando, su invocación, la tabla de estados de §5, las rutas canónicas y el sello.

**Rutas canónicas** (relativas a la raíz): `.specify/memory/constitution.md`, `.specify/assessments/<slug>/{intake,research,problem,concept,decision}.md`, `specs/<feature>/{spec,plan,tasks}.md` (Spec Kit crea `<feature>` como `NNN-slug`; no existe `.specify/specs/`) y `.specify/bugs/<slug>/{assessment,fix,test}.md`.

Sin `uv`, sin red y sin caché, o sin `bash` para `script: sh`, `init` sale 2 antes de escribir. `--no-speckit` deja el arnés **degradado** (`doctor` sale 1) hasta que un `ai-hub install` sin la bandera lo reactiva.

OpenSpec no forma parte del runtime. El directorio `openspec/` de este repositorio es un archivo histórico de cambios y no se lee, escribe ni proyecta.

---

## 4. Matriz de roles

`manifest.yaml` elige el preset; `core/engine/engine.yaml` define los roles. Los scopes concretos se resuelven contra `paths` del proyecto.

| Rol | Canonical | Puede escribir | No puede escribir | Gate |
|---|---|---|---|---|
| Prompt-Explorer | orchestrator (derivado) | — | Todo | — |
| Spec-Explorer | explorer-domain | `.ai-hub/work/**/findings.md`, `.specify/assessments/**` | Código | — |
| Reviewer-Exploration | orchestrator (derivado) | — | Todo | convergencia ≥ 95 % |
| Spec-Author | spec-author | `.specify/**`, `specs/**`, `.ai-hub/work/**` | Código | spec sin preguntas abiertas |
| Implementer-Frontend | implementer-frontend | Frontend del proyecto | Backend | build + tests |
| Implementer-Backend | implementer-backend | Backend del proyecto | Frontend | typecheck + tests |
| Reviewer-Architecture | reviewer-architecture | `.ai-hub/work/**/review-arch.md` | Código | PASS / NEEDS_FIX / BLOCKED |
| Reviewer-Tests | reviewer-tests | `.ai-hub/work/**/review-tests.md` | Código | cobertura declarada |
| Refuter | refuter | — (read-only) | Todo | REFUTED / NOT-REFUTED |

Los dos roles derivados los ejerce el orquestador; no tienen archivo propio.

**Panel de refutación.** Entre `CONVERGED` y `ai::in-review` está disponible un panel
adversarial de tres lentes (`refuter-correctness`, `refuter-security`, `refuter-tests`) más
`finding-verifier`, despachado por quien orquesta la revisión. Cada lente recibe exactamente
los cuatro inputs del contrato y nunca la conversación ni la defensa del builder. El
veredicto del panel es `REFUTED` o `NOT-REFUTED`; por hallazgo, el verifier emite
`CONFIRMED`, `REFUTED` o `UNPROVEN`, y sólo `CONFIRMED` puede bloquear. El rol Refuter
hereda todas las prohibiciones: es read-only (no escribe ningún archivo; su única salida es
el veredicto), no aprueba su propio trabajo, no mueve etiquetas — y `NOT-REFUTED` no es una
aprobación: afirma que el ataque falló, nada más.

### Contrato de cierre y cabeceras

Todo rol cierra su respuesta final con `AI-HUB-STATUS: <STATE> | artifact=<ruta|-> | reason=<código>[: <frase>]`; el contrato (estados, `reason` obligatorio, límite de rondas de `converge` y escalado por baja confianza) se genera desde `engine.yaml` en la regla `ai-hub-speckit`. Los agentes declaran `capabilities`, `max_turns` y `tier`, abstractos y sin proveedor; cada destino los proyecta desde su `agentFormat` y `manifest.agentModels` pone el modelo. El panel de refutación y `narrator` viajan en el preset `base`; `ai-hub review consolidate` consolida el panel por stdout.

### Prohibiciones

1. Un reviewer no escribe código, tests ni configuración.
2. Un implementer no cruza la frontera frontend/backend.
3. `Spec-Author` no implementa.
4. Nadie aprueba su propio trabajo ni mueve `ai::spec-ready`.
5. No se permiten `TODO`, `FIXME` ni placeholders.
6. El motor no contiene términos de dominio; el gate `doctor` lo comprueba.

---

## 5. Puerta humana y hash

`ai::spec-ready` nunca se auto-aprueba.

1. `Spec-Author` termina `specs/<feature>/spec.md`, `plan.md` y `tasks.md`.
2. El publisher calcula el SHA-256 del conjunto aprobable.
3. Publica y notifica con `iid + hash`.
4. Un humano autorizado aprueba.
5. `hermes-control` revalida identidad, issue, estado y hash.
6. Solo entonces se mueve a `ai::in-dev`.

**Canonicalización:** los tres archivos `specs/<feature>/plan.md`, `specs/<feature>/spec.md` y `specs/<feature>/tasks.md`, con rutas **relativas a la raíz del repositorio**, ordenadas, separador `/`; contenido normalizado a LF y sin BOM; por archivo `ruta + "\n" + bytes`; SHA-256 sobre la secuencia. Si falta alguno de los tres, la feature no se puede sellar. Renombrar la carpeta de la feature cambia el hash. Implementación de referencia: `core/src/speckit/seal.ts`.

**Vector de prueba.** Con `specs/001-demo/spec.md` = `# Demo\n`, `specs/001-demo/plan.md` = `# Plan\n` y `specs/001-demo/tasks.md` = `- [ ] T001 Demo\n`:

```text
seal-vector: 35a81eb3b064c4df23d8be843cc498284884366681c4afd7d16368cab0ddc15b
```

Cualquier cambio posterior invalida la aprobación. Un hash que no coincide se rechaza (fail-closed).

### Contrato de estados y etiquetas para `hermes-control`

Cada comando termina en un estado normalizado desde la salida de Spec Kit (en mayúsculas; `likely valid, needs reproduction` es `NEEDS_REPRODUCTION`; un comando sin veredicto de Spec Kit termina en `DONE` si su artefacto existe o en `BLOCKED`). `hermes-control` aplica el efecto; **ningún agente mueve una etiqueta**. `KILL` (assess-decide) e `INVALID` (bug-assess) solo **proponen** `ai::done`: la propuesta la hace `hermes-control` y la confirma un humano autorizado. Se mantienen las 7 etiquetas; no se crea ninguna.

| Estado | Efecto sobre la etiqueta |
|---|---|
| `DONE` | sin cambio de etiqueta; el artefacto declarado existe y el carril continúa |
| `BLOCKED` | ai::blocked con motivo y evidencia |
| `GO` | mantiene ai::in-spec; Spec-Author empieza la autoría de la feature |
| `NEEDS_CLARIFICATION` | mantiene ai::in-spec; se repite la etapa indicada |
| `KILL` | propone ai::done; hermes-control propone el cierre y un humano lo confirma |
| `CONVERGED` | ai::in-review |
| `NEEDS_WORK` | mantiene ai::in-dev; las tareas pendientes se añaden a tasks.md |
| `VALID` | sin cambio de etiqueta; el bug pasa a bug-fix |
| `NEEDS_REPRODUCTION` | ai::blocked; faltan datos para reproducir |
| `INVALID` | propone ai::done; hermes-control propone el cierre y un humano lo confirma |
| `APPLIED` | ai::in-review |
| `PARTIAL` | mantiene ai::in-dev |
| `NOT_APPLIED` | ai::blocked con motivo y evidencia |
| `VERIFIED` | ai::done a través de la revisión |
| `FAILED` | ai::blocked con motivo y evidencia |

La tabla se genera desde `exit_effects` de `core/engine/engine.yaml`; un test exige que coincidan. Los estados retirados (los que usaban los cuerpos propios de 0.2.x) los rechaza el gate `engine:retired-states`.

### Tres aprobaciones separadas

| Aprobación | Qué autoriza | Cómo | Qué no implica |
|---|---|---|---|
| Spec | pasar la feature a `ai::in-dev` con el sello de §5 | `aprobar <iid> <sello>` | ninguna ejecución: no crea concesión |
| Ejecución | que el runner ejecute una petición concreta (contenido, proyecto, worktree, efectos, base, sello, límites y caducidad, ligados por su hash) | `aprobar <iid> <hash de la petición>`; `rechazar` la deja no consumible | ningún cambio de etiqueta; se consume una sola vez |
| Entrega | integrar la petición de cambio en draft que abre el componente de entrega | la revisión y el merge los hace una persona en el tracker (el autor elegible o, si no, el owner) | el arnés nunca aprueba ni fusiona; un rol implementer no abre la petición |

**Despacho desde issues.** Con `control.dispatch` activado, una feature recorre tres respuestas humanas (ejecución de autoría, spec con su sello, ejecución de implementación) más el merge; una constitution, una ejecución más el merge. El despachador solo escribe las transiciones mecánicas de una lista cerrada (`ai::todo`→`ai::in-spec` al reclamar, la etiqueta vigente→`ai::in-review` solo con el draft abierto, `ai::in-review`→`ai::done` con el merge, cualquiera→`ai::blocked` por un fallo clasificado o por una petición rechazada, revocada o vencida), siempre con relectura de la etiqueta y una nota; `ai::spec-ready` y `ai::in-dev` siguen siendo de la persona. `decide` no publica la aprobación de una spec mientras corre la ronda o falta su cierre aceptado. Tras `aprobar <iid> <sello>`, el paso `ai::spec-ready → ai::in-dev` es una decisión `preapproved` que `hermes-control` aplica sin otra respuesta: deriva de la aprobación de la spec y no es una aprobación nueva. Cada ejecución despachada es una petición con su hash: rechazada (`request_rejected`), revocada (`grant_revoked`) o vencida con `expire: block` (`request_expired`) lleva la issue a `ai::blocked` en la invocación siguiente; con `expire: notify` solo avisa. Hay un solo asunto humano abierto por issue. `KILL` e `INVALID` siguen siendo propuestas que confirma un humano.

### Aplicación por `hermes-control` (lado del arnés: `ai-hub control`)

`hermes-control` nombra el componente y el perfil de Hermes por defecto. El perfil real es el de `manifest.control.profile` (y el del advisor, `manifest.advisor.profile`, por defecto `hermes-advisor`), elegido al instalar. Es un nombre local de Hermes: el nombre visible del bot lo pone Discord. Varios proyectos pueden compartir un perfil y su bot; cada uno tiene su script, job, ruta y skill, ligada a su canal.

La persona aprueba **solo por Discord**, con una gramática estricta: `aprobar <iid> <hash>` (8 a 64 hex del hash de la decisión; en la aprobación de una spec, el sello de arriba), `aprobar <iid> confirmar <ref>` (la referencia de 10 caracteres ligada a proyecto, decisión y caducidad), `aprobar <iid>` (solo muestra a un aprobador el hash, la referencia y los comandos; no escribe), `rechazar <iid> <motivo>` o `detalle <iid>`; un hash de longitud o caracteres inválidos se diagnostica (`hash_length`, `hash_charset`) y cualquier otro texto se ignora. Con varias decisiones abiertas en la issue, una respuesta que no elige una sola no escribe nada y las nombra. Solo cuentan los ids de `manifest.control.approvers` (lista vacía = aprobaciones desactivadas). `ai-hub control apply` relee la etiqueta (si cambió, la decisión se anula: manda GitLab), revalida el sello y el WIP, y escribe una sola actualización de etiqueta que retira las demás `ai::`; la aprobación de una spec deja además la nota `ai-hub:approved-hash=<sello>`, de la que el tick toma el hash. Una decisión sin respuesta caduca a las `ttlHours` (24): con `expire: block` la issue pasa a `ai::blocked` con `approval_expired` —la única escritura sin respuesta humana— y con `notify` solo se avisa.

---

## 6. Resolución de rutas y configuración

`resolveAiHubDir()` es la única forma de localizar el arnés. Orden:

1. `AI_HUB_DIR`
2. `dir` de `.ai-hubrc.json`
3. `./.ai-hub`
4. `./ai-hub`
5. ancestro más cercano con `manifest.yaml`

`.ai-hubrc.json` v2:

```json
{
  "version": 2,
  "dir": ".",
  "preset": "generic-ts",
  "targets": ["claude", "opencode", "pi", "cursor", "copilot"],
  "guardMode": "shadow"
}
```

Un `.ai-hubrc.json` v1 se lee y se migra; una fuente explícita que no contiene `manifest.yaml` falla en vez de continuar.

MCP es del consumidor: `mcp-manifest.yaml` en la raíz es la única fuente. Los presets no declaran `mcp.source`; sin ese archivo, `doctor` reporta `MCP: no configurado` y no se generan `.mcp.json`, `.cursor/mcp.json` ni `.vscode/mcp.json`.

---

## 7. Persistencia obligatoria

**Regla (PD-2):** `.planning/` es solo del taller; el consumidor usa `.ai-hub/{work,lessons,runs}`.

### Consumidor

`init`/`install` materializan, resueltos con `resolveAiHubDir()`:

| Ruta | Versionado | Contenido |
|---|---|---|
| `.ai-hub/work/<feature>/` | sí | Hallazgos, notas de implementación, informes de revisión, devoluciones y el informe del narrador |
| `.ai-hub/lessons.md` | sí (del proyecto; se crea una vez) | Lecciones; `sync` la proyecta como la regla `ai-hub-lessons` |
| `.ai-hub/runs/<run>/events.jsonl` | no (ignorado) | Telemetría de ejecuciones con esquema cerrado; retención `policy.runs.keep` (50) |

`ai-hub runs` es el único escritor de la telemetría y nunca guarda prompts, respuestas, contenido de archivos, tokens ni variables de entorno.

### Taller

`.planning/` pertenece al checkout de desarrollo. Una instalación no lo crea; `init --migrate` sale 2 y `memory`/`context` salen 0 con `no aplica en instalación`. El chat no es un almacén. En el taller, todo estado va a `.planning/`:

| Archivo | Contenido |
|---|---|
| `.planning/state.json` | Proyecto, preset, cambio activo, fase y conteo de tareas |
| `.planning/findings.md` | Hallazgos verificables |
| `.planning/impl_<name>.md` | Cambios, pruebas y desviaciones |
| `.planning/review_arch_<name>.md` | Revisión de arquitectura |
| `.planning/review_tests_<name>.md` | Cobertura y veredicto |
| `.planning/current.md` | Estado de la sesión |
| `.planning/memory.jsonl` | Ledger cerrado: eventos y decisiones |
| `.planning/history.md` | Decisiones, conflictos y cierres |

El ledger nunca escribe prompts, respuestas, contenido de archivos, tokens ni variables de entorno.

---

## 8. Guardias

`runPreflight(command, ctx)` es puro: no importa `node:fs`, `node:child_process` ni `node:net`. Devuelve `decision`, `rule` y `reason`.

- **danger**: borrado recursivo forzado, `mkfs`, escritura en dispositivo, fork bomb, push forzado, reset duro, SQL destructivo, pipe-to-shell.
- **trunk**: cierra la rama principal con señales de CI, despliegue o equipo, o por política explícita.
- **branch**: bloquea cambiar a una rama ocupada por otro worktree.
- **ship**: bloquea volver a la trunk con cambios sin commit o commits sin push.

- **read**: política de lectura sobre lecturas, ediciones, búsquedas y lectores de shell reconocidos (`cat`, `head`, `tail`, `less`, `more`, `bat`, `nl`, `type`, `Get-Content`, `grep`, `rg`, `findstr`, `Select-String`) contra rutas sensibles (claves SSH, credenciales de nube y CLI, `.env` salvo ejemplos, claves privadas, `config.yaml` y `.env` de perfiles de Hermes). Rutas normalizadas antes de comparar (relativas, `~`, separadores, mayúsculas solo donde el sistema de archivos no las distingue, destino real de los enlaces). Se desactiva con `policy.optOuts: [read]` sin afectar a las demás.

| Caso | `shadow` | `enforce` |
|---|---|---|
| Lectura que coincide con un patrón sensible | permitida con aviso redactado (patrón y acción) | denegada con el código `read:<patrón>` |
| Lectura reconocida con destino no verificable (variable, sustitución, comodín, ruta ausente) | permitida con aviso `read:unverifiable` | denegada, sin pedir confirmación |
| Archivo normal del proyecto | permitida sin aviso | permitida sin aviso |
| Manifiesto ilegible | permitida (el modo es desconocido) | permitida (el modo es desconocido) |
| Comando de shell no reconocido | no se evalúa | no se evalúa |

Límites: la shell arbitraria **no** está protegida (solo los lectores reconocidos); el aviso de `shadow` llega como mensaje del host y como registro redactado en `runs` v2 (`note_type: guard`), nunca con la ruta ni el contenido; sin el evaluador (`npx --no-install ai-hub` no resuelve) el hook falla abierto y `doctor` declara la política no efectiva en ese host; Cursor, Copilot y Pi no admiten hooks.

El runner de Hermes es autoritativo; los hooks locales son adaptadores finos. `guardMode` es `shadow` por defecto y `enforce` opt-in. Un adaptador que no puede construir el contexto falla abierto.

En el consumidor, `sync` proyecta los adaptadores como hooks **ejecutables** (`ai-hub hook pre|post|stop`): entradas gestionadas mezcladas por clave en `.claude/settings.json` (fuera del lock; nunca se sobrescribe ni se borra) y el plugin `.opencode/plugins/ai-hub.js`. Cursor, Copilot y Pi no admiten hooks y conservan la regla en prosa; `doctor` comprueba los hooks reales, no el markdown. `ask` llega al mecanismo de confirmación del host. El hook `post` compara el árbol antes y después de un paso de rol (`AI_HUB_ROLE` o el tipo de subagente del host), incluidos archivos sin rastrear y hashes, contra su `can_modify`: informa la violación y jamás revierte. La instantánea vive en `.ai-hub/runs/scope/` (ignorado); los hooks `pre`/`stop` registran además la ejecución de la sesión en `.ai-hub/runs/` (inicio, fin y duración).

---

## 9. Bloqueos y secretos

Ante un fallo: mover a `ai::blocked` o proponerlo, comentar motivo y evidencia, registrar en `.planning/current.md` y esperar decisión humana.

`.env` y credenciales nunca se versionan. El PAT de GitLab se inyecta por entorno (`GITLAB_TOKEN`); nunca se escribe en artefactos, comentarios ni logs.

En el consumidor, las credenciales del arnés viven en `.ai-hub/.env`, que `init` ignora antes de que exista; el paquete solo materializa `.ai-hub/.env.example` con `CHANGEME` y jamás escribe un `.env` por su cuenta. Lo crea la persona, a mano o en el paso opcional del asistente interactivo (saltable, enmascarado, nunca con `--yes`). Ningún agente pide tokens. Los comandos que los necesitan se ejecutan con `ai-hub env exec -- <cmd>`; `doctor` comprueba solo presencia (`env:ignored`, `env:keys`) y, con `--online`, la identidad redactada (`tracker:token`). Los snapshots de `.backups/` excluyen `.ai-hub/.env` y `.ai-hub/runs/`.

El paquete escribe solo dos credenciales, siempre lo que teclea la persona en un paso opt-in de `init` y nunca por su cuenta (detalle en `core/SECURITY.md` › Credentials the package writes):

- `GITLAB_TOKEN` (con `GITLAB_URL`), en `.ai-hub/.env`, desde el paso del tracker del asistente;
- `DISCORD_BOT_TOKEN` (con `DISCORD_ALLOWED_USERS`, `DISCORD_ALLOWED_CHANNELS` y `DISCORD_HOME_CHANNEL`), en el `.env` del perfil Hermes de control (`hermes-control` salvo que `manifest.control.profile` diga otro), fuera del repositorio, desde el paso de control (interactivo, o `--connect-hermes` con `--discord-token-stdin`).

La credencial del tracker del advisor (`AI_HUB_TRACKER_URL_<ID>`, `AI_HUB_TRACKER_TOKEN_<ID>`, en el `.env` del perfil del advisor) no es un tercer token tecleado: `ai-hub advisor enroll` y el paso de control de `init` **copian** el token del tracker de `.ai-hub/.env` cuando el advisor no tiene credencial para el proyecto y se pidió el acceso de escritura (sin pregunta: lo decidió el propietario); un token propio entra solo con `--tracker-token-stdin` y `--use-project-token` renueva la copia. La copia comparte la identidad y el alcance del proyecto en GitLab y su revocación; no es aislamiento. Si el token del proyecto rota, la copia no lo sigue: lo avisa `ai-hub advisor enroll --check`, y `doctor` solo comprueba presencia (limitación aceptada). `draft` y `confirm` nunca cargan `.ai-hub/.env`.

Además de credenciales, el `.env` de un perfil de Hermes recibe de AI-Hub solo **claves de comportamiento** de una allowlist cerrada; hoy una sola, `DISCORD_NO_THREAD_CHANNELS`, en el `.env` del perfil del advisor (`ai-hub advisor enroll` y el paso de control). No es una credencial: es la lista de canales donde el gateway no abre un hilo por @mención. Su valor contiene solo ids numéricos de canal, separados por comas; se fusiona por clave (unión sin duplicados, idempotente, las demás claves intactas) y un valor nuevo o heredado con un `#nombre` o cualquier cosa no numérica hace fallar el paso antes de escribir, sin imprimir el valor. AI-Hub no escribe `discord.auto_thread` ni ninguna otra clave del `config.yaml` del perfil, y no reinicia el gateway: solo las @menciones nuevas dejan de abrir hilos, los hilos existentes no cambian y el reinicio lo hace la persona.

El paso de control escribe además el bloque gestionado de `SOUL.md` y habilita la plataforma webhook con el bloque `platforms.webhook` (`enabled`, `extra.port`) del `config.yaml` del perfil dueño del listener, nunca con claves `WEBHOOK_*` en el `.env`; cuando ese dueño es otro perfil (el `default` bajo el multiplexor), solo con `--webhook-owner <perfil>` o la pregunta interactiva que lo nombra, y con copia previa de su `config.yaml`. No escribe ningún secreto: el de la ruta lo genera Hermes, y un `WEBHOOK_SECRET` del operador queda intacto. Ninguna credencial se imprime ni se registra; la salida de Hermes que se muestra ante un fallo va redactada. El modo `0600` no cambia las ACL en Windows, y una carpeta sincronizada (OneDrive) puede subir `.ai-hub/.env` aunque git lo ignore.

**Retiro del host.** Todo lo que la instalación deja en Hermes tiene un comando que lo retira (tabla en `core/README.md` › Retiro de lo que AI-Hub escribe en el host): `ai-hub control unenroll --yes` retira el script, el job, la ruta y la skill de este proyecto (`control-poll-<proyecto>.sh`, `<perfil>-poll-<proyecto>`, `ai-hub-gitlab-<proyecto>`, `skills/ai-hub-control-<proyecto>`), y nunca toca un script cuyo `REPO=` es otra raíz ni lo de otro proyecto del mismo perfil; `--legacy` retira el par `control-poll.sh` / `ai-hub-control-poll`, la ruta `ai-hub-gitlab` y la skill `ai-hub-control` de versiones anteriores solo si son de esta raíz; un perfil se borra solo con `--delete-profile control|advisor` y confirmación por perfil. El job de un proyecto borrado o movido se limpia a mano: `hermes -p <perfil> cron pause <job>` (verificado desde Hermes 0.23.4) y `hermes -p <perfil> cron remove <job>` (sin verificar). `ai-hub purge` borra solo el repositorio.

**Despacho y aislamiento.** El harness de un run despachado corre en un proveedor de aislamiento verificado con `ai-hub control dispatch --verify-isolation` (HOME, `HERMES_HOME`, credenciales centinela y remoto temporales; nunca el `~/.git-credentials` ni el `~/.gitconfig` reales); su entorno no recibe el token del tracker, el de Discord, el agente SSH, los helpers de git ni ninguna clave de `.ai-hub/.env`. El aislamiento cubre archivos y credenciales montadas, no servicios alcanzables por red. El push solo lo hace `ai-hub delivery open`, como proceso aparte, tras un cierre aceptado.

Toda escritura del paquete tiene destino declarado en `core/src/writes/targets.ts` (propiedad, sensibilidad, regenerable, escritor y retención): los generados y el estado se reemplazan con la transacción X2 bajo lock y sin copia adyacente; las credenciales se fusionan bajo lock y nunca se copian; la configuración ajena existente no se reemplaza nunca (D-65): archivo nuevo en exclusiva o propuesta pendiente. Una escritura externa en el sitio tras la última comprobación queda en una captura (`external_write_detected`; `ai-hub captures list|release`); un reemplazo externo por rename no se detecta y no se informa como protegido. Volver por debajo de la versión mínima compatible (0.21.0) no está soportado, y `ai-hub purge` borra el estado duradero de `.ai-hub/runs/control/state/` sin que un snapshot lo recupere. Detalle y verificaciones pendientes (modo 700 POSIX y 1.16 en Linux): `core/SECURITY.md` › Writes, custody and recovery.

---

## 10. Checklist de cumplimiento

- [ ] Leí `AGENTS.md` completo y apliqué la precedencia.
- [ ] Registré hallazgos, cambios y revisiones en `.planning/`.
- [ ] Usé `resolveAiHubDir()` y no hardcodeé `.ai-hub/`.
- [ ] Respeté el scope de mi rol y el `paths` del proyecto.
- [ ] No aprobé mi propio trabajo ni moví `ai::spec-ready`.
- [ ] Dejé la issue en el estado correcto o en `ai::blocked` con motivo y evidencia.
- [ ] No introduje términos de dominio en `core/src/`.
- [ ] `ai-hub doctor` y `ai-hub drift` están en verde.

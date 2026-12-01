# Guía de estilo regional: Español técnico neutral (`es`)

Aplica junto con `references/writing.md`. **Reescribe directamente desde la versión canónica en inglés con prosa natural de ingeniería en español; evita traducciones literales y calcos del inglés (spanglish).**

## Referencias a Partes y Lecciones
- **Módulo (Part):** `"Part A"`, `"Part B"`, `"Part C"`... (igual que la insignia en la interfaz).
- **Referencia a una lección:** `"Part A, Lección 2"`.
- **Referencia a varias lecciones del mismo módulo:** `"Part A (Lección 1, Lección 2)"`.
- Nunca dejes etiquetas en inglés como `"Part X, Lesson N"` ni expongas identificadores internos (`L1-2`, `M3`, `S02`) al estudiante.

## Registro y Trato
- Tutea directamente al estudiante (`"tú"` / imperativo directo: `"Ejecuta..."`, `"Observa..."`) y usa la primera persona del plural (`"veamos"`, `"comprobemos"`) al analizar un trazo compartido.
- No uses primera persona singular (`"yo"`, `"mi"`, `"en mi opinión"`). Mantén un tono directo, preciso y sobrio, sin hipérboles ni elogios vacíos.

## Terminología y Calcos Prohibidos
- Conserva en inglés (con comillas invertidas cuando corresponda) los identificadores técnicos usados cotidianamente por desarrolladores: `API`, `LLM`, `request`, `response`, `prompt`, `token`, `SSE`, `tool call`, `agent`, `workflow`, `schema`, `JSON`, `commit`. Explica cada concepto nuevo con una frase breve y un ejemplo concreto la primera vez que aparece.
- **Evita calcos del inglés:**
  - Usa `"ejecutar"` en lugar de `"correr código"`.
  - Usa `"comprobar"` / `"verificar"` en lugar de `"chequear"`.
  - Usa `"compatible con"` / `"admite"` en lugar de `"soporta"`.
  - Prefiere voz activa o pasiva refleja (`"se envía una petición"`) en lugar de pasivas perifrásticas largas (`"la petición es enviada por el cliente..."`).
- No filtres notas internas de investigación (`verbatim`, `"según los apuntes de investigación"`, `"la fuente no menciona"`).

## Do / Don't
- **Don't (calco literal):** *"Cuando tú corres una llamada de API al modelo, el contexto anterior no es soportado automáticamente por el servidor en la siguiente llamada."*
  **Do (español de ingeniería):** *"La API de un LLM no conserva estado entre peticiones; el cliente debe volver a enviar los turnos anteriores si necesita mantener el contexto."*

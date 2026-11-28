# Schema and Bilingual Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make capability terms present only in parameter schemas searchable, and let generated bilingual synonyms improve Chinese and English queries without manual aliases.

**Architecture:** Extract bounded, canonical search text and high-confidence anchors from each live catalog schema. Feed independent schema fields into both matchers with document-frequency gating, and extend the existing asynchronous metadata/cache pipeline with `enKeywords`; core admission and activation remain unchanged.

**Tech Stack:** ESM JavaScript, Node.js `node:test`, existing DSH catalog and LLM metadata pipeline.

**Spec:** `docs/superpowers/specs/2026-11-18-schema-bilingual-search-design.md`

## Global Constraints

- No new runtime dependency, vector model, manual synonym table, or DSH core change.
- Search never waits for LLM; schema-only local search works with `autoMetadata=false`.
- Live `tools.catalog(scope)` remains the only source of tool existence; hits remain `{name, description, activated}`.
- Every behavior change follows RED → GREEN and uses real matcher/cache/generator functions.
- Do not deploy production or publish remotely in this implementation round.

## Review Focus

- Cyclic, oversized, throwing, or polluted schemas: extraction must degrade without rejecting search; Task 1 pins this.
- Generic names such as `path`, `format`, and `content`: they must not independently flood results; Task 2 pins DF gating.
- Mixed Chinese queries with an unmatched action token: a rare schema anchor must still admit the intended tool; Task 2 pins this.
- Schema key reordering versus semantic edits: only the latter changes metadata signatures; Tasks 1 and 3 pin this.
- Old cache entries and unavailable models: local schema results remain available and background failures stay contained; Tasks 3 and 4 pin this.

---

### Task 1: Canonical Schema Extraction and Catalog Transport

**Files:**
- Create: `lib/schema-search.js`
- Create: `tests/schema-search.test.js`
- Modify: `lib/shadow.js:70-94`
- Test: `tests/gateway.test.js`, `tests/own-admission.test.js`

**Interfaces:**
- Produces: `extractSchemaSearch(parameters: unknown): { text: string, anchors: string[] }`.
- Produces: `ShadowRegistry.catalogTools(): Map<string, {description: string, schemaText: string, schemaAnchors: string[]}>`.
- Preserves: `managedNames(): string[]`, reserved filtering, and sync/admission behavior.

- [ ] **Step 1: Write failing extraction tests** covering property/title/enum/const/example extraction, key-order canonical equality, semantic difference, cycles, throwing getters, `__proto__` keys, and configured bounds. Assert literal `text`/`anchors` for a small `format: enum ['pdf','csv']` schema.
- [ ] **Step 2: Run `node --test tests/schema-search.test.js`** and confirm failure because the module/behavior is absent.
- [ ] **Step 3: Implement bounded extraction** in `lib/schema-search.js` with stable key ordering, cycle detection, safe own-property reads, and separate anchor/text output.
- [ ] **Step 4: Add failing catalog transport tests** proving a catalog `{name, description, parameters}` yields schema text while `managedNames()` and activation behavior are unchanged.
- [ ] **Step 5: Run the focused tests to verify RED, update `catalogTools()` and its consumers minimally, then rerun to GREEN.** Existing consumers that only iterate names must not need schema awareness.
- [ ] **Step 6: Commit `feat: 索引工具参数 schema 文本`** with Task 1 files only.

### Task 2: Schema-Aware English and Chinese Matching

**Files:**
- Modify: `lib/tool-catalog.js:143-258,394-491`
- Create: `tests/search-schema.test.js`
- Modify: `tests/search-english.test.js`, `tests/search-chinese-tokenized.test.js`, `tests/catalog-baseline.test.js`, `tests/search-holdout.test.js`

**Interfaces:**
- Consumes: internal entries with `schemaText`, `schemaAnchors`, and optional generated keywords.
- Preserves: existing name/description/alias priority and public match return entries.

- [ ] **Step 1: Write failing real-matcher tests** for an `office_convert` entry whose description lacks format terms but whose schema anchors include `pdf`/`csv`; assert `pdf`, `csv`, `PDF`, and `把报告转成pdf` recall it.
- [ ] **Step 2: Add adversarial tests** proving generic `path`/`format` terms do not independently recall the directory, rare schema hits rank below name/alias hits, and a browser schema enum `screenshot` does not displace the existing `read_image` alias hit.
- [ ] **Step 3: Run `node --test tests/search-schema.test.js`** and verify the expected zero-hit/ranking RED failures.
- [ ] **Step 4: Implement independent schema fields in both paths.** Compute schema anchor document frequency from the current entries; only rare anchors may independently admit, while schema descriptions/generic terms contribute only coverage or low-weight ranking. Do not concatenate schema into public descriptions.
- [ ] **Step 5: Run the new tests, all search tests, baseline and holdout to GREEN.** Any intentional ranking change must be justified by the spec, not hidden by deleting assertions.
- [ ] **Step 6: Commit `feat: 支持中英文 schema 能力检索`** with Task 2 files only.

### Task 3: Generated English Synonyms and Schema-Sensitive Cache

**Files:**
- Modify: `lib/search-metadata.js`
- Modify: `lib/metadata-generator.js`
- Modify: `lib/metadata-coordinator.js`
- Modify: `lib/tool-catalog.js`
- Modify: `tests/search-metadata.test.js`, `tests/metadata-generator.test.js`, `tests/metadata-coordinator.test.js`, `tests/search-dynamic-metadata.test.js`, `tests/search-english-invariance.test.js`

**Interfaces:**
- Changes: `metadataSignature(name, description, schemaText = "")`; prompt version becomes a new bilingual/schema version.
- Adds: metadata `{enKeywords: string[]}` alongside existing `cnSummary`/`cnKeywords` with equivalent validation and defensive copies.
- Consumes: prompt tool records may include `schemaText`; generated `enKeywords` enter only non-CJK matching and do not alter local schema fallback.

- [ ] **Step 1: Write failing signature/cache tests** proving semantic schema changes change signatures, key reordering does not, and `enKeywords` survive put/get/save/load with validation and no caller mutation.
- [ ] **Step 2: Write failing generator/coordinator tests** proving prompts include canonical schema text, responses require useful English synonyms including cross-language equivalents, and decorated entries carry defensive `enKeywords` copies.
- [ ] **Step 3: Run the focused tests and confirm RED for missing fields/old preimage.**
- [ ] **Step 4: Implement prompt-version, signature, parser, store, prompt and coordinator changes.** Preserve batch all-or-nothing validation, old-cache read tolerance, latest-variant fallback, asynchronous failure containment and LLM-free behavior.
- [ ] **Step 5: Replace the obsolete English-invariance expectation with the new contract:** local name/description/schema behavior stays deterministic; current-signature `enKeywords` may add/reorder English hits, while stale metadata never becomes authoritative.
- [ ] **Step 6: Run all metadata and search tests to GREEN, then commit `feat: 生成双语同义词并跟踪 schema 变化`.**

### Task 4: Real Tool Search Integration, Documentation, and Release Candidate Verification

**Files:**
- Modify: `index.js:218-231,284-317`
- Modify: `README.md`, `package.json`, relevant existing design/status documents
- Modify: `tests/integration.test.js`, `tests/search-dynamic-metadata.test.js`, `tests/search-english-invariance.test.js`, `tests/own-admission.test.js`

**Interfaces:**
- Connects: live catalog schema records, generated bilingual metadata, and both match paths inside real `tool_search.execute`.
- Preserves: async nonblocking generation, empty-query pagination, hits schema, activation and restore behavior.

- [ ] **Step 1: Add failing integration tests** for schema-only pdf/csv discovery with `autoMetadata=false`, English generated-synonym discovery, mixed Chinese discovery, unchanged hits fields, and model failure fallback.
- [ ] **Step 2: Run focused integration tests to RED, then map the new catalog values into internal entries, attach `enKeywords` for non-CJK queries, and update tool_search description/docs to advertise schema and bilingual lookup.**
- [ ] **Step 3: Run focused integration tests to GREEN; bump the plugin to `0.3.4` without widening peer ranges or changing dependencies.**
- [ ] **Step 4: Run `npm test` and `node --unhandled-rejections=strict --test tests/*.test.js`; record exact totals.** Then install the already published `dsh-tools-0.2.2-rc.3.unified.2.tgz` in an isolated copy and rerun both modes there, never in production.
- [ ] **Step 5: Review the complete diff and run `git diff --check`; commit `feat: 完成双语 schema 检索集成`.** Leave GitHub publication and production deployment for explicit user confirmation.

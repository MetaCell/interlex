// Generic parser for an ontology's JSON-LD: every term it declares, the hierarchies that place
// them, and the cells among them with their phenotypes and facets. Dependency-free.
//
// A cell's phenotypes are read from the flat `neurdf.*` predicates wherever the record is typed as
// carrying them, which is the point of neurdf: no OWL class expression has to be walked. Only a
// cell without that typing has its owl:Restriction blank nodes read instead.

import type {
  OntologyGraph,
  GraphNode,
  ResolvedRef,
  RefKind,
  CellTerm,
  CellProperty,
  CellAnnotations,
  CellMapping,
  HierarchyRelation,
  MappingEvidence,
  ValueCombinator,
  OntologyMeta,
  OntologySpec,
  OntologyTerm,
  ParsedOntology,
  HierarchyNode,
  Facet,
  FacetValue,
  PredicateDisplay,
  SourceRef,
} from "../components/CellCards/model/types";
import type { FieldSource, FieldSources } from "../components/CellCards/model/mappings";
import { DEFAULT_FIELD_SOURCES } from "../components/CellCards/config/mappingDefaults";

// Which source fills which model field is configuration, not code: `FieldSources` binds `title`,
// `description`, the citation and every annotation to an ordered list of predicates, so an
// ontology that names its terms with `skos:prefLabel` needs no edit here. The model's own shape is
// not configurable — a `CellTerm` always has a title and a description, whatever fills them.
// See components/CellCards/model/mappings.ts and config/mappingDefaults.ts for the built-in list.

// --- label + value helpers -------------------------------------------------

type LabelLike =
  | string
  | { "@value"?: string }
  | Array<string | { "@value"?: string }>;

const firstString = (v: unknown): string | undefined => {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    for (const item of v) {
      const s = firstString(item);
      if (s) return s;
    }
    return undefined;
  }
  if (v && typeof v === "object" && "@value" in (v as object)) {
    const val = (v as { "@value"?: unknown })["@value"];
    return typeof val === "string" ? val : undefined;
  }
  return undefined;
};

const isBlankNode = (id: string): boolean => id.startsWith("_:");
export const isIri = (id: string): boolean => id.includes("://");

// --- prefix table: the parsed file's own @context ---------------------------

// Prefix -> base IRI, read from the graph's @context. Every curie <-> IRI conversion below goes
// through it, so no prefix is known to the front end: `npokb:997` is `@context.npokb` + `997`,
// i.e. http://uri.interlex.org/npo/uris/neurons/997, and an ontology that names its terms with a
// different prefix needs no edit here. Every CURIE prefix the shipped graph uses is declared in
// its @context.
export type Prefixes = Record<string, string>;

// A JSON-LD @context mixes prefix declarations ("npokb": ".../neurons/") with term definitions
// ("definition": ".../IAO_0000115"), and either may be written as an object ({"@id": …}). Both
// are kept: expansion only looks up the part before a ":", where a term name cannot appear, and
// compaction requires a non-empty local part, which a term's own IRI cannot leave behind.
export const contextPrefixes = (context?: Record<string, unknown>): Prefixes => {
  const out: Prefixes = {};
  for (const [key, value] of Object.entries(context || {})) {
    if (key.startsWith("@")) continue; // @vocab / @base / @version are not prefixes
    const base =
      typeof value === "string"
        ? value
        : value && typeof value === "object"
          ? firstString((value as { "@id"?: unknown })["@id"])
          : undefined;
    if (base) out[key] = base;
  }
  return out;
};

// The longest declared base that covers the IRI wins, since a context routinely declares both a
// family and its members (".../obo/" and ".../obo/UBERON_") and only the longer one names the
// term. The base must leave a local part behind, which is what stops a term definition — an IRI
// complete in itself — from being read as a prefix.
export const compactIri = (iri: string, prefixes: Prefixes): string | undefined => {
  let best = "";
  let bestPrefix = "";
  for (const [prefix, base] of Object.entries(prefixes)) {
    if (base.length > best.length && iri.length > base.length && iri.startsWith(base)) {
      best = base;
      bestPrefix = prefix;
    }
  }
  return best ? `${bestPrefix}:${iri.slice(best.length)}` : undefined;
};

const DOI_IRI = /^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/.+)$/i;

// An @id in the one compact spelling, whichever the file used: JSON-LD compaction leaves an IRI
// whole when its prefix ends in `_` (NCBITaxon, UBERON, ILX) but not in `/` (MBA, NCBIGene), so
// the same kind of term arrives either way. A curie stays as written; an IRI the @context covers
// becomes its curie; anything else stays whole, never shortened to a tail that may name others.
export const toCompactId = (id: string, prefixes: Prefixes): string => {
  if (!isIri(id)) return id;
  const curie = compactIri(id, prefixes);
  if (curie) return curie;
  // A DOI is its whole path: the tail alone ("sciadv.adj9173") is not one anybody recognises. Tom's
  // display form is `doi:10.1126/sciadv.adj9173` (#187). The `/` keeps it from compacting as a
  // qname, so the file declares no prefix for it and it is spelled out here, after any it does.
  const doi = DOI_IRI.exec(id)?.[1];
  return doi ? `doi:${doi}` : id;
};

// Compact an @id (curie or IRI) into { curie, kind } against the @context.
const classify =(id: string, prefixes: Prefixes): { curie: string; kind: RefKind } => {
  const compact = toCompactId(id, prefixes);
  if (!isIri(compact)) return { curie: compact, kind: kindForPrefix(compact.split(":")[0], id) };
  const tail = id.split(/[/#]/).filter(Boolean).pop() || id;
  return { curie: tail, kind: "external" };
};

const kindForPrefix = (prefix: string, id: string): RefKind => {
  switch (prefix) {
    case "UBERON":
      return "uberon";
    case "CHEBI":
      return "chebi";
    case "NCBIGene":
      return "ncbigene";
    case "NCBITaxon":
      return "ncbitaxon";
    case "ILX":
    case "ilxtr":
    case "npokb":
    case "NIFEXT":
    case "ilxcr":
      return "interlex";
    default:
      return id.includes("interlex.org") ? "interlex" : "external";
  }
};

// Full IRI for linking out: expand a curie through the @context, pass an IRI through. "" when the
// file declares no base for the prefix, which the UI reads as "not addressable" and renders as
// plain text rather than a dead link.
export const toIri = (id: string, prefixes: Prefixes): string => {
  if (isIri(id)) return id;
  const [prefix, ...rest] = id.split(":");
  const base = prefixes[prefix];
  return base ? base + rest.join(":") : "";
};

// One spelling to compare two ids by. An id whose prefix the file does not declare stays as written.
const expandId = (id: string, prefixes: Prefixes): string => toIri(id, prefixes) || id;

// --- graph index + reference resolution ------------------------------------

type Index = Map<string, GraphNode>;

const indexGraph = (graph: GraphNode[]): Index => {
  const idx: Index = new Map();
  for (const node of graph) {
    const id = node["@id"];
    if (typeof id === "string") idx.set(id, node);
  }
  return idx;
};

// A predicate key reduced to its local name, so a source can be matched whatever prefix the file
// wrote it under. "rdfs:label" -> "label", "http://…/hasSPARCMap" -> "hasSPARCMap".
const localNameOf = (key: string, prefixes: Prefixes): string =>
  classify(key, prefixes).curie.split(":").pop() || "";

// Where one predicate's values land on the model. Annotation fields are single-purpose — one
// predicate fills one slot — so the configured sources are inverted once into a lookup the
// per-node loop can hit directly, instead of testing every key against every field.
type FieldTarget =
  | { slot: "sources" }
  | { slot: "refs"; field: "dataCitations" }
  | { slot: "text"; field: "atlasAnnotation" | "curatorNotes" | "alertNotes" }
  | { slot: "links"; field: "sparcTranscriptomicsLinks" | "sparcMaps" | "nervoSensusLinks" }
  | { slot: "temporaryId" }
  | { slot: "generatedLabel" }
  | { slot: "errors" }
  | { slot: "property" }
  | { slot: "mapping"; evidence: MappingEvidence };

interface ParseContext {
  idx: Index;
  prefixes: Prefixes;
  fields: FieldSources;
  // `fields.cellType` as IRIs, since the same class is a curie in one file and spelled out in another.
  neurdfTypes: Set<string>;
  // Exact key -> target, and (for fields declaring `matchLocalName`) local name -> target.
  exact: Map<string, FieldTarget>;
  local: Map<string, FieldTarget>;
  // Upper-cased "this phenotype is not specified" id prefixes.
  missing: string[];
}

const buildContext = (
  idx: Index,
  prefixes: Prefixes,
  fields: FieldSources
): ParseContext => {
  const exact = new Map<string, FieldTarget>();
  const local = new Map<string, FieldTarget>();

  // First registration wins, so a key claimed by two fields behaves as the ordered checks it
  // replaces did.
  const claim = (field: FieldSource, target: FieldTarget) => {
    for (const key of field.sources) {
      if (!exact.has(key)) exact.set(key, target);
      if (field.matchLocalName) {
        const name = localNameOf(key, prefixes);
        if (name && !local.has(name)) local.set(name, target);
      }
    }
  };

  claim(fields.literatureCitation, { slot: "sources" });
  claim(fields.dataCitation, { slot: "refs", field: "dataCitations" });
  claim(fields.atlasAnnotation, { slot: "text", field: "atlasAnnotation" });
  claim(fields.curatorNote, { slot: "text", field: "curatorNotes" });
  claim(fields.alertNote, { slot: "text", field: "alertNotes" });
  claim(fields.temporaryId, { slot: "temporaryId" });
  claim(fields.generatedLabel, { slot: "generatedLabel" });
  claim(fields.error, { slot: "errors" });
  claim(fields.sparcTranscriptomicsLink, { slot: "links", field: "sparcTranscriptomicsLinks" });
  claim(fields.sparcMap, { slot: "links", field: "sparcMaps" });
  claim(fields.nervoSensusLink, { slot: "links", field: "nervoSensusLinks" });
  for (const [evidence, sources] of Object.entries(fields.crossNomenclature)) {
    claim({ sources }, { slot: "mapping", evidence: evidence as MappingEvidence });
  }
  // Literal-valued predicates surfaced as properties (not neurdf refs), so they are facetable and
  // can fill a tile row.
  claim(fields.literalProperties, { slot: "property" });

  return {
    idx,
    prefixes,
    fields,
    neurdfTypes: new Set(fields.cellType.sources.map((type) => expandId(type, prefixes))),
    exact,
    local,
    missing: fields.missingValuePrefixes.map((p) => p.toUpperCase()),
  };
};

const targetFor = (key: string, ctx: ParseContext): FieldTarget | undefined => {
  const direct = ctx.exact.get(key);
  if (direct) return direct;
  if (!ctx.local.size || parseNeurdfKey(key, ctx.prefixes)) return undefined; // a phenotype family
  return ctx.local.get(localNameOf(key, ctx.prefixes));
};

// The first of a field's sources this node actually carries a string for, and how far down the
// fallback chain it was found (which is what tells a curated definition from a generated one).
const firstFieldText = (
  node: GraphNode | undefined,
  field: FieldSource,
  ctx: ParseContext
): { text: string; rank: number } | undefined => {
  if (!node) return undefined;
  for (let rank = 0; rank < field.sources.length; rank++) {
    const key = field.sources[rank];
    const direct = firstString(node[key]);
    if (direct) return { text: direct, rank };
    if (!field.matchLocalName) continue;
    const wanted = localNameOf(key, ctx.prefixes);
    for (const candidate of Object.keys(node)) {
      if (localNameOf(candidate, ctx.prefixes) !== wanted) continue;
      const text = firstString(node[candidate]);
      if (text) return { text, rank };
    }
  }
  return undefined;
};

// The same walk as `firstFieldText`, for a field that names a URL rather than saying something:
// it answers an absolute IRI instead of the text. Both authoring shapes count — a reference
// (`{"@id": …}`, how the graph writes MIRO:development_community) and an `xsd:anyURI` literal
// (how this ontology's curators write every other link predicate, e.g. ilx:hasNervoSensusLink).
const firstFieldIri = (
  node: GraphNode | undefined,
  field: FieldSource,
  ctx: ParseContext
): string | undefined => {
  if (!node) return undefined;
  const linkOf = (value: unknown): string | undefined => {
    for (const item of Array.isArray(value) ? value : [value]) {
      const id =
        item && typeof item === "object" && !("@value" in (item as object))
          ? String((item as JsonLdRefish)["@id"] ?? "")
          : firstString(item);
      const iri = id && toIri(id, ctx.prefixes);
      if (iri) return iri;
    }
    return undefined;
  };
  for (const key of field.sources) {
    const direct = linkOf(node[key]);
    if (direct) return direct;
    if (!field.matchLocalName) continue;
    const wanted = localNameOf(key, ctx.prefixes);
    for (const candidate of Object.keys(node)) {
      if (localNameOf(candidate, ctx.prefixes) !== wanted) continue;
      const iri = linkOf(node[candidate]);
      if (iri) return iri;
    }
  }
  return undefined;
};

// Some cells carry a "TEMP:MISSING_" placeholder meaning the phenotype is *not specified*. It is
// not a real term, so it must never surface as a value / facet option / tile chip.
const isMissingSentinel = (id: string, ctx: ParseContext): boolean => {
  const upper = id.toUpperCase();
  return ctx.missing.some((prefix) => upper.startsWith(prefix));
};

const labelFor = (id: string, ctx: ParseContext): string =>
  firstFieldText(ctx.idx.get(id), ctx.fields.title, ctx)?.text ||
  classify(id, ctx.prefixes).curie; // fall back to a compact curie when no label exists

// Turn a predicate value (ref object, array, @list, or literal) into ResolvedRefs.
//
// `@list` matters: the union/intersection families serialise their members as a JSON-LD list
// ({"@list":[{...},{...}]}), and `neurdf.eqv.uo:hasSomaLocatedIn` is the *only* soma-location
// predicate on 61 of the 161 Precision cells. Treating a list object as an unrecognised value
// silently dropped the property for all of them.
//
// With `intersection`, a list that mixes InterLex terms with outside ones is one claim, not
// several: `[ilxtr:HigherExpression, NCBIGene:4916]` is the gene *and* its being higher, so the
// InterLex term travels with the gene as its qualifier instead of becoming a value of its own.
const resolveValue = (raw: unknown, ctx: ParseContext, intersection = false): ResolvedRef[] => {
  const out: ResolvedRef[] = [];
  const push = (item: unknown) => {
    if (item && typeof item === "object" && "@list" in (item as object)) {
      const list = (item as { "@list"?: unknown })["@list"];
      if (Array.isArray(list)) {
        const members = resolveValue(list, ctx);
        out.push(...(intersection ? qualified(members) : members));
      }
      return;
    }
    if (item && typeof item === "object" && "@id" in (item as object)) {
      const id = String((item as JsonLdRefish)["@id"]);
      if (isBlankNode(id) || isMissingSentinel(id, ctx)) return; // skip restriction blanks + "not specified" sentinels
      const { curie, kind } = classify(id, ctx.prefixes);
      out.push({
        id,
        compactId: toCompactId(id, ctx.prefixes),
        curie,
        label: labelFor(id, ctx),
        iri: toIri(id, ctx.prefixes),
        kind,
      });
    } else if (item && typeof item === "object" && "@value" in (item as object)) {
      // JSON-LD literal object, e.g. {"@value":"foo"} / {"@value":"foo","@language":"en"}
      const v = (item as { "@value"?: unknown })["@value"];
      const s = v == null ? "" : String(v);
      if (s) out.push({ id: s, compactId: s, curie: s, label: s, iri: "", kind: "literal" });
    } else if (typeof item === "string") {
      if (isMissingSentinel(item, ctx)) return;
      out.push({ id: item, compactId: item, curie: item, label: item, iri: "", kind: "literal" });
    }
  };
  if (Array.isArray(raw)) raw.forEach(push);
  else push(raw);
  return out;
};

const qualified = (members: ResolvedRef[]): ResolvedRef[] => {
  const qualifier = members.find((m) => m.kind === "interlex");
  const subjects = members.filter((m) => m.kind !== "interlex");
  return qualifier && subjects.length ? subjects.map((s) => ({ ...s, qualifier })) : members;
};

type JsonLdRefish = { "@id"?: unknown };

// Labelled from the cited work's own node ahead of the title chain every other reference goes
// through: that chain ends in `dc:title`, which would caption each source with the paper's full
// title. A label the chain finds elsewhere (a cited record's `rdfs:label`) still stands.
const citedWork = (ref: ResolvedRef, ctx: ParseContext): SourceRef => {
  const node = ctx.idx.get(ref.id);
  const title = firstFieldText(node, ctx.fields.citationTitle, ctx)?.text;
  const label = firstFieldText(node, ctx.fields.citationLabel, ctx)?.text;
  return { ...ref, label: label || (ref.label === title ? ref.curie : ref.label), title };
};

// --- neurdf predicate families ---------------------------------------------

// Recognised by IRI, never by the prefix label a file binds it to: the published NPO file writes
// `neurdf.eqv:`, while InterLex serialises an ontology a group assembles with generated labels
// (`ns2:`) for the very same namespace.
const NEURDF_PREDICATE_BASE = "http://uri.interlex.org/tgbugs/uris/readable/neurdf/pred/";

// ".../pred/eqv/hasSomaLocatedIn"               (neurdf.eqv:)     -> { family:'eqv', negated:false, localName:… }
// ".../pred/eqv/neg/hasMorphologicalPhenotype"  (neurdf.eqv.neg:) -> { family:'eqv', negated:true, … }
// ".../pred/eqv/union/hasSomaLocatedIn"         (neurdf.eqv.uo:)  -> { …, combinator:'or'  }  (owl:unionOf)
// ".../pred/eqv/intsec/hasExpressionPhenotype"  (neurdf.eqv.io:)  -> { …, combinator:'and' }  (owl:intersectionOf)
const parseNeurdfKey = (
  key: string,
  prefixes: Prefixes
): {
  family: "eqv" | "ent";
  negated: boolean;
  combinator?: ValueCombinator;
  localName: string;
} | null => {
  const iri = toIri(key, prefixes);
  if (!iri.startsWith(NEURDF_PREDICATE_BASE)) return null;
  const [family, ...qualifiers] = iri.slice(NEURDF_PREDICATE_BASE.length).split("/");
  const localName = qualifiers.pop();
  if (!localName) return null;
  return {
    family: family === "ent" ? "ent" : "eqv",
    negated: qualifiers.includes("neg"),
    combinator: qualifiers.includes("union") ? "or" : qualifiers.includes("intsec") ? "and" : undefined,
    localName,
  };
};

// A source label like "DRG TG Calca+Bmpr1b human (Bhuiyan2024)" carries its provenance in a
// trailing parenthetical; the Cross-Nomenclature table shows it as its own Source column.
const trailingParenthetical = (label: string): string | undefined =>
  /\(([^()]+)\)\s*$/.exec(label)?.[1];

const emptyAnnotations = (): CellAnnotations => ({
  atlasAnnotation: [],
  curatorNotes: [],
  alertNotes: [],
  dataCitations: [],
  errors: [],
  sparcTranscriptomicsLinks: [],
  sparcMaps: [],
  nervoSensusLinks: [],
});

const asType = (t: unknown): string[] =>
  Array.isArray(t) ? (t as string[]) : typeof t === "string" ? [t] : [];

const isOntologyNode = (n: GraphNode): boolean => asType(n["@type"]).includes("owl:Ontology");

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : value == null ? [] : [value];

const refId = (item: unknown): string =>
  item && typeof item === "object" ? String((item as JsonLdRefish)["@id"] ?? "") : "";

const OWL = "http://www.w3.org/2002/07/owl#";
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";

// Each name under its namespace IRI and under the conventional prefix, which is how a type stays
// spelled when the file declares no such prefix.
const vocabulary = (namespace: string, prefix: string, names: string[]): string[] =>
  names.flatMap((name) => [`${namespace}${name}`, `${prefix}:${name}`]);

const PROPERTY_TYPES = new Set([
  ...vocabulary(OWL, "owl", [
    "ObjectProperty",
    "DatatypeProperty",
    "AnnotationProperty",
    "OntologyProperty",
    "TransitiveProperty",
    "SymmetricProperty",
    "AsymmetricProperty",
    "ReflexiveProperty",
    "IrreflexiveProperty",
    "FunctionalProperty",
    "InverseFunctionalProperty",
  ]),
  ...vocabulary(RDF, "rdf", ["Property"]),
]);

const hasTypeIn = (node: GraphNode, types: Set<string>, prefixes: Prefixes): boolean =>
  asType(node["@type"]).some((type) => types.has(expandId(type, prefixes)));

const hasNeurdfType = (node: GraphNode, ctx: ParseContext): boolean =>
  hasTypeIn(node, ctx.neurdfTypes, ctx.prefixes);

const relationOf = (node: GraphNode, prefixes: Prefixes): HierarchyRelation =>
  hasTypeIn(node, PROPERTY_TYPES, prefixes) ? "subPropertyOf" : "subClassOf";

// A node the graph only mentions (a label for a referenced value, a parent that lives in another
// ontology) carries no rdf:type, and is not one of this ontology's terms.
const isDeclaredTerm = (node: GraphNode): boolean => {
  const id = node["@id"];
  return (
    typeof id === "string" &&
    !isBlankNode(id) &&
    asType(node["@type"]).length > 0 &&
    !isOntologyNode(node)
  );
};

// The named terms a node points at through a relation. A blank node there is a class expression
// (an owl:Restriction), not a parent.
const namedRefs = (node: GraphNode | undefined, field: FieldSource): string[] => {
  if (!node) return [];
  return field.sources.flatMap((key) =>
    asArray(node[key])
      .map(refId)
      .filter((id) => id && !isBlankNode(id))
  );
};

// The ids a header annotation names, as written: a reference or, as curators write most link
// predicates, a literal holding the id.
const fieldRefs = (node: GraphNode | undefined, field: FieldSource, ctx: ParseContext): string[] => {
  if (!node) return [];
  const wanted = new Set(field.sources);
  const wantedLocal = new Set(
    field.matchLocalName ? field.sources.map((key) => localNameOf(key, ctx.prefixes)) : []
  );
  const out: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith("@")) continue;
    if (!wanted.has(key) && !wantedLocal.has(localNameOf(key, ctx.prefixes))) continue;
    for (const item of asArray(value)) {
      const id = refId(item) || firstString(item);
      if (id && !isBlankNode(id)) out.push(id);
    }
  }
  return [...new Set(out)];
};

// --- public API -------------------------------------------------------------

const mergeValues = (existing: ResolvedRef[], incoming: ResolvedRef[]): ResolvedRef[] => {
  const byId = new Map(existing.map((r) => [r.id, r]));
  for (const r of incoming) if (!byId.has(r.id)) byId.set(r.id, r);
  return [...byId.values()];
};

// Two readings of one predicate on one cell, folded into a single property.
const mergeProperty = (prev: CellProperty | undefined, next: CellProperty): CellProperty => {
  if (!prev) return next;
  return {
    localName: next.localName,
    // prefer eqv over ent; always union the values
    family: prev.family === "eqv" ? "eqv" : next.family,
    negated: next.negated,
    // Only keep the combinator when both readings agree — a union merged with a plain
    // assertion has no single "or"/"and" reading, so it is better left unstated.
    combinator: prev.combinator === next.combinator ? prev.combinator : undefined,
    values: mergeValues(prev.values, next.values),
  };
};

// --- OWL class expressions (the non-neurdf fallback) -------------------------

// A cell not typed as neurdf has no flat phenotype predicates: its phenotypes are the
// owl:Restriction blank nodes under owl:equivalentClass (what defines it) and rdfs:subClassOf
// (what it entails). They are read into the same `CellProperty` shape neurdf yields, and whatever
// has no flat reading — alternatives across different properties, nesting past the limit — is
// left out rather than misreported.
const OWL_EXPRESSION_DEPTH = 8;

const owlValue = (node: GraphNode, name: string): unknown => node[`owl:${name}`] ?? node[`${OWL}${name}`];

const listMembers = (value: unknown): unknown[] =>
  asArray(value).flatMap((item) => {
    const list = item && typeof item === "object" ? (item as { "@list"?: unknown })["@list"] : undefined;
    return Array.isArray(list) ? list : [item];
  });

// The anonymous class expression a value holds: a blank node of the graph, or one embedded in
// place. A named class is not an expression.
const expressionOf = (item: unknown, ctx: ParseContext): GraphNode | undefined => {
  if (!item || typeof item !== "object" || "@value" in item || "@list" in item) return undefined;
  const id = (item as JsonLdRefish)["@id"];
  if (typeof id !== "string") return item as GraphNode;
  return isBlankNode(id) ? ctx.idx.get(id) || (item as GraphNode) : undefined;
};

const restrictionFiller = (restriction: GraphNode): unknown =>
  owlValue(restriction, "someValuesFrom") ??
  owlValue(restriction, "allValuesFrom") ??
  owlValue(restriction, "hasValue");

// The named classes a restriction's filler comes down to. A nested restriction ("soma located in
// some *part of* X") is cut down to the entity it ends in, which is how neurdf flattens it too.
const fillerOf = (
  value: unknown,
  ctx: ParseContext,
  depth: number
): { ids: string[]; combinator?: ValueCombinator } => {
  const ids: string[] = [];
  let combinator: ValueCombinator | undefined;
  if (depth > OWL_EXPRESSION_DEPTH) return { ids };
  for (const item of asArray(value)) {
    const id = refId(item);
    if (id && !isBlankNode(id)) {
      ids.push(id);
      continue;
    }
    const expression = expressionOf(item, ctx);
    if (!expression) continue;
    const union = owlValue(expression, "unionOf");
    const members = union ?? owlValue(expression, "intersectionOf");
    if (members) {
      ids.push(...listMembers(members).flatMap((member) => fillerOf(member, ctx, depth + 1).ids));
      combinator = union ? "or" : "and";
    } else if (owlValue(expression, "onProperty")) {
      ids.push(...fillerOf(restrictionFiller(expression), ctx, depth + 1).ids);
    }
  }
  return { ids, combinator };
};

const readOwlPhenotypes = (
  node: GraphNode,
  ctx: ParseContext,
  properties: Record<string, CellProperty>,
  negated: Record<string, CellProperty>
) => {
  const add = (
    predicate: string,
    family: CellProperty["family"],
    isNegated: boolean,
    ids: string[],
    combinator?: ValueCombinator
  ) => {
    const localName = localNameOf(predicate, ctx.prefixes);
    const values = resolveValue(ids.map((id) => ({ "@id": id })), ctx);
    if (!localName || !values.length) return;
    const bucket = isNegated ? negated : properties;
    bucket[localName] = mergeProperty(bucket[localName], {
      localName,
      family,
      negated: isNegated,
      combinator,
      values,
    });
  };

  const walk = (value: unknown, family: CellProperty["family"], isNegated: boolean, depth: number) => {
    if (depth > OWL_EXPRESSION_DEPTH) return;
    for (const item of asArray(value)) {
      const expression = expressionOf(item, ctx);
      if (!expression) continue;
      const property = refId(owlValue(expression, "onProperty"));
      if (property) {
        const { ids, combinator } = fillerOf(restrictionFiller(expression), ctx, depth + 1);
        add(property, family, isNegated, ids, combinator);
        continue;
      }
      const intersection = owlValue(expression, "intersectionOf");
      if (intersection) {
        walk(listMembers(intersection), family, isNegated, depth + 1);
        continue;
      }
      const complement = owlValue(expression, "complementOf");
      if (complement) {
        walk(complement, family, !isNegated, depth + 1);
        continue;
      }
      // A union reads as one property's alternatives ("soma in A or B") only when every member
      // restricts that same property.
      const alternatives = listMembers(owlValue(expression, "unionOf")).map((member) =>
        expressionOf(member, ctx)
      );
      const restricted = new Set(
        alternatives.map((member) => (member ? refId(owlValue(member, "onProperty")) : ""))
      );
      const [only] = [...restricted];
      if (restricted.size !== 1 || !only) continue;
      add(
        only,
        family,
        isNegated,
        alternatives.flatMap((member) => fillerOf(restrictionFiller(member as GraphNode), ctx, depth + 1).ids),
        "or"
      );
    }
  };

  walk(owlValue(node, "equivalentClass"), "eqv", false, 0);
  walk(ctx.fields.parent.sources.flatMap((key) => asArray(node[key])), "ent", false, 0);
};

// A gene a cell expresses is a marker gene wherever the graph states it: the narrow predicate
// (`hasNucleicAcidExpressionPhenotype`) is the first of `fields.markerGene`, and the genes the
// broader ones name are gathered onto it, so every view reads one place. The broader predicates
// also hold proteins and classes of receptor, which are not marker genes — only values that are
// genes, or that say how a gene is expressed, move over. Their own property stays as it was.
const gatherMarkerGenes = (properties: Record<string, CellProperty>, ctx: ParseContext): void => {
  const [primary, ...broader] = ctx.fields.markerGene.sources.map((key) =>
    localNameOf(key, ctx.prefixes)
  );
  if (!primary) return;
  const genes = broader.flatMap((name) =>
    (properties[name]?.values || []).filter((v) => v.kind === "ncbigene" || v.qualifier)
  );
  if (!genes.length) return;
  const prev = properties[primary];
  const from = properties[broader.find((name) => properties[name]) as string];
  properties[primary] = prev
    ? { ...prev, values: mergeValues(prev.values, genes) }
    : { localName: primary, family: from.family, negated: false, values: mergeValues([], genes) };
};

const buildTerm = (node: GraphNode, ctx: ParseContext): OntologyTerm => {
  const id = String(node["@id"]);
  const relation = relationOf(node, ctx.prefixes);
  const definition = definitionOf(node, ctx);
  const parentField = relation === "subPropertyOf" ? ctx.fields.propertyParent : ctx.fields.parent;
  return {
    id,
    curie: classify(id, ctx.prefixes).curie,
    iri: toIri(id, ctx.prefixes),
    label: labelFor(id, ctx),
    rdfTypes: asType(node["@type"]).map((type) => toCompactId(type, ctx.prefixes)),
    definition: definition?.text,
    definitionCurated: definition?.curated,
    relation,
    parents: [...new Set(namedRefs(node, parentField))].filter((parent) => parent !== id),
  };
};

const buildCell = (node: GraphNode, term: OntologyTerm, ctx: ParseContext): CellTerm => {
  const properties: Record<string, CellProperty> = {};
  const negated: Record<string, CellProperty> = {};
  const annotations = emptyAnnotations();
  const mappings: CellMapping[] = [];
  let sources: SourceRef[] = [];

  for (const [key, raw] of Object.entries(node)) {
    // Where this predicate lands is `fields`, inverted into a lookup by `buildContext`. Annotations
    // are deliberately kept off `properties`: everything on `properties` becomes a facet in the
    // grid sidebar as soon as the "Displayed properties" toggle is off, and a curator note or a
    // deep-link URL is not a phenotype.
    const target = targetFor(key, ctx);
    if (target) {
      switch (target.slot) {
        case "sources":
          // a cell may cite several publications
          sources = resolveValue(raw, ctx).map((ref) => citedWork(ref, ctx));
          break;
        case "refs":
          annotations[target.field] = resolveValue(raw, ctx);
          break;
        case "text":
          // These are plain strings in the graph; resolveValue normalises the literal shapes.
          annotations[target.field] = resolveValue(raw, ctx).map((r) => r.label);
          break;
        case "links":
          // The same link can be asserted under more than one prefix; merge rather than overwrite.
          annotations[target.field] = mergeValues(
            annotations[target.field],
            resolveValue(raw, ctx)
          );
          break;
        case "temporaryId":
          annotations.temporaryId = resolveValue(raw, ctx)[0]?.curie;
          break;
        case "generatedLabel":
          annotations.generatedLabel = firstString(raw);
          break;
        case "errors":
          annotations.errors = resolveValue(raw, ctx).map((r) => r.curie);
          break;
        case "mapping":
          for (const ref of resolveValue(raw, ctx)) {
            // A cell can be related to the same record by more than one relation; the table keeps
            // one row where the stronger claim (an explicit description) wins over an inferred
            // mapping, while every relation is kept for the graph to draw.
            const prev = mappings.find((m) => m.ref.id === ref.id);
            if (prev) {
              if (target.evidence === "described") prev.evidence = target.evidence;
              if (!prev.predicates.includes(key)) prev.predicates.push(key);
              continue;
            }
            mappings.push({
              ref,
              evidence: target.evidence,
              predicates: [key],
              source: trailingParenthetical(ref.label),
            });
          }
          break;
        case "property": {
          // Keyed by local name, as every `CellProperty` is.
          const local = localNameOf(key, ctx.prefixes);
          const values = resolveValue(raw, ctx);
          if (local && values.length) {
            properties[local] = { localName: local, family: "eqv", negated: false, values };
          }
          break;
        }
      }
      continue;
    }
    const parsed = parseNeurdfKey(key, ctx.prefixes);
    if (!parsed) continue; // skip @id/@type/owl:*/rdfs:*/etc.
    const values = resolveValue(raw, ctx, parsed.combinator === "and");
    if (!values.length) continue;
    const bucket = parsed.negated ? negated : properties;
    bucket[parsed.localName] = mergeProperty(bucket[parsed.localName], { ...parsed, values });
  }

  if (!hasNeurdfType(node, ctx)) readOwlPhenotypes(node, ctx, properties, negated);

  gatherMarkerGenes(properties, ctx);

  return {
    ...term,
    properties,
    negated,
    sources,
    mappings,
    annotations,
  };
};

// Everything past `curatedDescriptionSources` is reported as uncurated, so the UI can say where
// the text came from instead of passing generated output off as a definition.
const definitionOf = (
  node: GraphNode,
  ctx: ParseContext
): { text: string; curated: boolean } | undefined => {
  const hit = firstFieldText(node, ctx.fields.description, ctx);
  return hit
    ? { text: hit.text, curated: hit.rank < ctx.fields.curatedDescriptionSources }
    : undefined;
};

// What the hierarchy needs to know of a term to place it.
export type HierarchyItem = Pick<OntologyTerm, "id" | "label" | "curie" | "iri" | "parents">;

// Build the hierarchy of `items` over the parent links they assert: a forest or, given `roots`,
// the tree(s) hanging from them.
//
// A reasoned file has each term assert a direct link to the root class **as well as** to its real
// parent(s) — taken literally that yields a flat list of children. A transitive reduction drops
// every parent that another parent already implies, which recovers the curated shape.
//
// The reduced links are still a DAG, not a tree: several dozen terms of the merged NPO file keep
// more than one direct parent. Drawing a term's whole subtree under each of them left every view
// to pick its own "main" path — the Cell Card's widget took the first one a depth-first walk met,
// the relationship graph took them all — so they disagreed. Instead each term is filed under one
// *primary* parent, the one closest to the top (Filippo's rule), and its subtree hangs there;
// under every other parent it is a `secondary` leaf, drawn with an asterisk.
//
// Without roots the result is a forest: the items none of the others is a parent of are its top
// level, whether they assert no parent or only ones that live outside `items`. The ontology
// document scopes those terms but is not a class they are a subclass of, so it is no row of the
// tree (Filippo).
export const buildHierarchy = (items: HierarchyItem[], roots: HierarchyItem[] = []): HierarchyNode[] => {
  const rootIds = new Set(roots.map((root) => root.id));
  const placeable = items.filter((item) => !rootIds.has(item.id));
  const inScope = new Set(placeable.map((item) => item.id));
  // Where a term with no parent in scope is filed: under the first root or, in a forest, under
  // the empty key its top level is read from.
  const top = roots[0]?.id ?? "";

  const parentsOf = new Map<string, string[]>();
  for (const item of placeable) {
    parentsOf.set(
      item.id,
      item.parents.filter((p) => p !== item.id && (rootIds.has(p) || inScope.has(p)))
    );
  }

  const ancestorCache = new Map<string, Set<string>>();
  const ancestorsOf = (id: string): Set<string> => {
    const cached = ancestorCache.get(id);
    if (cached) return cached;
    const out = new Set<string>();
    const stack = [...(parentsOf.get(id) || [])];
    while (stack.length) {
      const cur = stack.pop() as string;
      if (out.has(cur)) continue;
      out.add(cur);
      stack.push(...(parentsOf.get(cur) || []));
    }
    ancestorCache.set(id, out);
    return out;
  };

  const childrenOf = new Map<string, string[]>();
  const fileUnder = (parent: string, id: string) => {
    const siblings = childrenOf.get(parent);
    if (siblings) siblings.push(id);
    else childrenOf.set(parent, [id]);
  };
  for (const item of placeable) {
    const parents = parentsOf.get(item.id) || [];
    // Keep a parent only when no *other* parent already reaches it: that other parent is the
    // more specific one, and this link is the entailed shortcut.
    const direct = parents.filter((p) => !parents.some((q) => q !== p && ancestorsOf(q).has(p)));
    for (const parent of direct.length ? direct : parents.length ? parents : [top]) {
      fileUnder(parent, item.id);
    }
  }

  const byId = new Map([...roots, ...placeable].map((item) => [item.id, item]));
  const termFields = (termId: string) => {
    const { label, curie, iri } = byId.get(termId) as HierarchyItem;
    return { termId, label, curie, iri };
  };
  const labelOf = (termId: string) => byId.get(termId)?.label ?? termId;
  const byLabel = (a: string, b: string) => labelOf(a).localeCompare(labelOf(b));
  for (const kids of childrenOf.values()) kids.sort(byLabel);

  // Breadth-first over the label-ordered rows, so the parent that first reaches a term is the
  // closest to the top, and among equally close ones the one drawn first: a reader scanning the
  // tree meets a term's own position before any asterisked one at the same depth.
  const primaryParentOf = new Map<string, string>();
  const place = (queue: string[]) => {
    for (let i = 0; i < queue.length; i++) {
      for (const kid of childrenOf.get(queue[i]) || []) {
        if (rootIds.has(kid) || primaryParentOf.has(kid)) continue;
        primaryParentOf.set(kid, queue[i]);
        queue.push(kid);
      }
    }
  };
  place(roots.length ? [...rootIds] : [top]);

  // Classes that are each other's subclass (how a reasoner states an equivalence) have no way in
  // from the top: every one of them has a parent in scope. The first by label opens the loop.
  for (const item of [...placeable].sort((a, b) => byLabel(a.id, b.id))) {
    if (primaryParentOf.has(item.id)) continue;
    fileUnder(top, item.id);
    (childrenOf.get(top) as string[]).sort(byLabel);
    primaryParentOf.set(item.id, top);
    place([item.id]);
  }

  // Recursion follows primary links only, which get one step further from the top each time, so a
  // cycle closes on a secondary leaf instead of recursing forever.
  const childrenAt = (termId: string, path: string): HierarchyNode[] =>
    (childrenOf.get(termId) || []).map((kid) => {
      const kidPath = path ? `${path}/${kid}` : kid;
      const primaryParent = primaryParentOf.get(kid);
      if (primaryParent === termId) {
        return { id: kidPath, ...termFields(kid), children: childrenAt(kid, kidPath) };
      }
      return {
        id: kidPath,
        ...termFields(kid),
        children: [],
        secondary: true,
        primaryParentLabel: primaryParent ? labelOf(primaryParent) : undefined,
      };
    });

  return roots.length
    ? roots.map((root) => ({ id: root.id, ...termFields(root.id), children: childrenAt(root.id, root.id) }))
    : childrenAt(top, "");
};

// The ontology header. Title, description, version and community link are fixed fields of the
// model; which annotation fills each is the matching `fields.ontology*` binding.
export const parseOntologyMeta = (
  graph: GraphNode[],
  fields: FieldSources = DEFAULT_FIELD_SOURCES,
  prefixes: Prefixes = {}
): OntologyMeta => {
  // No graph index: every field here is a literal or an external reference on the ontology node,
  // never a node the graph has to be walked for.
  const ctx = buildContext(new Map(), prefixes, fields);
  const onto = graph.find(isOntologyNode);
  const title = firstFieldText(onto, fields.ontologyTitle, ctx)?.text || "Ontology";
  return {
    iri: onto ? String(onto["@id"] ?? "") : "",
    title,
    description: firstFieldText(onto, fields.ontologyDescription, ctx)?.text,
    version: firstFieldText(onto, fields.ontologyVersion, ctx)?.text,
    communityLink:
      firstFieldIri(onto, fields.ontologyCommunityLink, ctx) ||
      fields.ontologyCommunityLinkFallback ||
      undefined,
  };
};

// Parse the graph into cells that are (transitively) subClassOf `rootClass`.
// Row labels and tooltips ship inside the ontology: the ilxtr:* property nodes carry
// ilxtr:displayLabel ("Soma location") and ilxtr:shortDefinition, which between them cover 14
// of the 15 neurdf local names Precision cells use. Reading them here keeps the UI's wording
// in the curators' hands instead of a hardcoded map in the front end — the mappings document's
// `predicates` section is only the fallback for what the file omits. Which annotation carries
// each is itself a field binding (`fields.predicateLabel` / `predicateDescription`).
//
// Keyed by *local name* (`hasSomaLocatedIn`), because that is how a CellProperty is keyed,
// while the annotation lives on the `ilxtr:hasSomaLocatedIn` node.
export const parsePredicateDisplay = (
  graph: GraphNode[],
  prefixes: Prefixes = {},
  fields: FieldSources = DEFAULT_FIELD_SOURCES
): Record<string, PredicateDisplay> => {
  // No graph index: a display annotation is a literal on the property node, never a reference.
  const ctx = buildContext(new Map(), prefixes, fields);
  const out: Record<string, PredicateDisplay> = {};
  for (const node of graph) {
    const id = node["@id"];
    if (typeof id !== "string") continue;
    const label = firstFieldText(node, fields.predicateLabel, ctx)?.text;
    const description = firstFieldText(node, fields.predicateDescription, ctx)?.text;
    if (!label && !description) continue;
    // "ilxtr:hasSomaLocatedIn" and the expanded IRI both reduce to the same local name.
    const localName = localNameOf(id, prefixes);
    if (!localName) continue;
    out[localName] = {
      localName,
      label: label || out[localName]?.label || humanizeLocalName(localName),
      description: description || out[localName]?.description,
    };
  }
  return out;
};

// Every annotation the ontology's header carries, in the order the file states them. Values resolve
// against the whole graph, so a term the header points at reads by its label.
const parseOntologySpec = (graph: GraphNode[], ctx: ParseContext): OntologySpec => {
  const onto = graph.find(isOntologyNode);
  const header = Object.entries(onto || {})
    .filter(([key]) => !key.startsWith("@"))
    .map(([key, raw]) => ({
      predicate: toCompactId(key, ctx.prefixes),
      values: resolveValue(raw, ctx),
    }))
    .filter((row) => row.values.length > 0);
  const hasTerms = graph.some(
    (n) => n !== onto && typeof n["@id"] === "string" && !isBlankNode(n["@id"])
  );
  return { header, hasTerms };
};

// The ids of the root classes the grid is restricted to, in the graph's own spelling: the ones the
// ontology's header names or, when it names none, the one configured for the ontology.
const rootClassIds = (graph: GraphNode[], configuredRoot: string, ctx: ParseContext): string[] => {
  const named = fieldRefs(graph.find(isOntologyNode), ctx.fields.ontologyRootClass, ctx);
  const roots = named.length ? named : configuredRoot ? [configuredRoot] : [];
  if (!roots.length) return roots;
  // The header may spell a class out where the links to it use its curie, or the reverse.
  const spelling = new Map<string, string>();
  const note = (id: string) => {
    const key = expandId(id, ctx.prefixes);
    if (!spelling.has(key)) spelling.set(key, id);
  };
  for (const node of graph) {
    const id = node["@id"];
    if (typeof id !== "string" || isBlankNode(id)) continue;
    note(id);
    namedRefs(node, ctx.fields.parent).forEach(note);
  }
  return [...new Set(roots.map((id) => spelling.get(expandId(id, ctx.prefixes)) ?? id))];
};

// Every node filed under one of `roots`, however many links down. Walked over the whole graph
// rather than the declared terms: the chain up to a root may run through a class the file only
// mentions.
const descendantsOf = (roots: string[], graph: GraphNode[], ctx: ParseContext): Set<string> => {
  const childrenOf = new Map<string, string[]>();
  for (const node of graph) {
    const id = node["@id"];
    if (typeof id !== "string" || isBlankNode(id)) continue;
    for (const parent of namedRefs(node, ctx.fields.parent)) {
      const key = expandId(parent, ctx.prefixes);
      const children = childrenOf.get(key);
      if (children) children.push(id);
      else childrenOf.set(key, [id]);
    }
  }
  const rootKeys = new Set(roots.map((id) => expandId(id, ctx.prefixes)));
  const found = new Set<string>();
  const queue = [...rootKeys];
  for (let i = 0; i < queue.length; i++) {
    for (const child of childrenOf.get(queue[i]) || []) {
      const key = expandId(child, ctx.prefixes);
      if (rootKeys.has(key) || found.has(child)) continue;
      found.add(child);
      queue.push(key);
    }
  }
  return found;
};

// Which of the declared terms the grid shows as cells.
//
// With a root class, the classes that descend from it: the restriction is the ontology's own, and
// holds whether or not a class carries the neurdf typing. Without one nothing narrows the set, and
// that typing is the only thing left that tells a cell from any other class of the file.
const isCellIn = (
  roots: string[],
  graph: GraphNode[],
  ctx: ParseContext
): ((node: GraphNode, term: OntologyTerm) => boolean) => {
  if (!roots.length) return (node) => hasNeurdfType(node, ctx);
  const descendants = descendantsOf(roots, graph, ctx);
  return (_node, term) => term.relation === "subClassOf" && descendants.has(term.id);
};

const byLabel = (a: OntologyTerm, b: OntologyTerm) => a.label.localeCompare(b.label);

// `configuredRoot` restricts the grid for an ontology whose header names no root class of its own.
export const parseNeurdf = (
  data: OntologyGraph,
  configuredRoot: string,
  fields: FieldSources = DEFAULT_FIELD_SOURCES
): ParsedOntology => {
  const graph = data["@graph"] || [];
  // The file's own prefix declarations, which every curie <-> IRI conversion below reads.
  const prefixes = contextPrefixes(data["@context"]);
  const idx = indexGraph(graph);
  const ctx = buildContext(idx, prefixes, fields);

  const roots = rootClassIds(graph, configuredRoot, ctx);
  const isCell = isCellIn(roots, graph, ctx);
  const terms: OntologyTerm[] = [];
  const cells: CellTerm[] = [];
  for (const node of graph) {
    if (!isDeclaredTerm(node)) continue;
    const term = buildTerm(node, ctx);
    terms.push(term);
    if (isCell(node, term)) cells.push(buildCell(node, term, ctx));
  }
  terms.sort(byLabel);
  cells.sort(byLabel);

  const rootClasses = resolveValue(roots.map((id) => ({ "@id": id })), ctx);
  return {
    meta: parseOntologyMeta(graph, fields, prefixes),
    spec: parseOntologySpec(graph, ctx),
    terms,
    rootClasses,
    cells,
    hierarchy: buildHierarchy(cells, rootClasses.map((root) => ({ ...root, parents: [] }))),
    predicateDisplay: parsePredicateDisplay(graph, prefixes, fields),
  };
};

// Readable fallback title for a predicate with no configured label: drop the "has" prefix
// and "Phenotype" suffix, split camelCase into words (design: section titles come from a
// displayLabel, never a raw predicate name). e.g. hasExpressionPhenotype -> "Expression".
const humanizeLocalName = (s: string): string => {
  const core = s.replace(/^has/, "").replace(/Phenotype$/, "");
  const words = core.replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : s;
};

// Build facets (checkbox filter groups) from the values present across all cells.
// minOptions omits any facet offering fewer than that many distinct values — a facet with a
// single option can't narrow the results, so it is useless as a filter and dropped.
export const buildFacets = (
  cells: CellTerm[],
  localNames: string[],
  titles: Record<string, string>,
  tooltips: Record<string, string> = {},
  minOptions = 1
): Facet[] => {
  const facets: Facet[] = [];
  for (const localName of localNames) {
    const counts = new Map<string, FacetValue>();
    for (const cell of cells) {
      const prop =
        localName === "source"
          ? cell.sources.length
            ? { values: cell.sources }
            : undefined
          : cell.properties[localName];
      if (!prop) continue;
      for (const v of prop.values) {
        const existing = counts.get(v.compactId);
        if (existing) existing.count += 1;
        else
          counts.set(v.compactId, {
            key: v.compactId,
            label: v.label,
            curie: v.curie,
            iri: v.iri,
            kind: v.kind,
            count: 1,
          });
      }
    }
    if (counts.size >= minOptions) {
      facets.push({
        localName,
        title: titles[localName] || humanizeLocalName(localName),
        tooltip: tooltips[localName],
        // Most frequent value first, so the collapsed list shows the ones that
        // actually narrow the results; labels break ties.
        values: [...counts.values()].sort(
          (a, b) => b.count - a.count || a.label.localeCompare(b.label)
        ),
      });
    }
  }
  return facets;
};

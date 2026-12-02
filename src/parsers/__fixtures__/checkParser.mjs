// Assertions for neurdfParser against the trimmed fixture. See README.md in this directory.
//   npx vite-node src/parsers/__fixtures__/checkParser.mjs
// Exits non-zero on the first failure.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  parseNeurdf,
  parsePredicateDisplay,
  buildFacets,
  buildHierarchy,
  contextPrefixes,
  toCompactId,
} from "../neurdfParser";
import { hasTranscriptomicProfile } from "../../components/CellCards/CellCard/widgetVisibility";
import { buildNervoSensusLink, atlasCellKey } from "../../components/CellCards/CellCard/nervoSensusLink";
import { buildRelationGraph } from "../../components/CellCards/CellCard/buildRelationGraph";
import {
  SUBCLASSES,
  SUPERCLASSES,
  hierarchyNeighbours,
  landingTab,
  relationHierarchy,
  relationsIn,
  scopedTerms,
  termTypeCounts,
  termsOfType,
} from "../../components/CellCards/services/ontologyGridService";
import { primaryPath, superclassTree } from "../../components/CellCards/model/hierarchy";
import { ontologyHierarchy } from "../ontologyTermAdapter";
import { resolveMappings } from "../../components/CellCards/config/mappingsService";
import { DEFAULT_MAPPINGS } from "../../components/CellCards/config/mappingDefaults";

const here = dirname(fileURLToPath(import.meta.url));
const data = JSON.parse(readFileSync(join(here, "neurdf-precision-sample.jsonld"), "utf8"));

let failed = 0;
const check = (name, actual, expected) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}\n         expected ${e}\n         actual   ${a}`);
  }
};

const { cells, predicateDisplay, meta } = parseNeurdf(data, "ilxtr:NeuronPrecision");
const byId = Object.fromEntries(cells.map((c) => [c.id, c]));

console.log("parseNeurdf");
check("finds the three fixture cells", cells.length, 3);

// The breadcrumb's "Community hub" link. IRI-valued, so it needs the reference reader rather than
// the literal one the other header fields use — the failure mode is a silent `undefined` that
// hides the link on an ontology that does name a community.
check(
  "the community link is read off the owl:Ontology node",
  meta.communityLink,
  "https://github.com/SciCrunch/NIF-Ontology"
);

// --- the @list regression -----------------------------------------------------
// npokb:934 carries soma location ONLY as neurdf.eqv.uo:hasSomaLocatedIn, a JSON-LD @list.
// Before the fix resolveValue ignored @list, so this property vanished entirely.
const union = byId["npokb:934"].properties.hasSomaLocatedIn;
console.log("\n@list unwrapping (npokb:934)");
check("soma location is present", Boolean(union), true);
check(
  "both list members resolve, with labels",
  union?.values.map((v) => v.label),
  ["dorsal root ganglion", "trigeminal ganglion"]
);
check("union semantics are preserved as 'or'", union?.combinator, "or");

// A plain family must NOT claim a combinator — its values are independent assertions, not
// alternatives, and rendering them as "A or B" would overstate what the ontology says.
console.log("\nplain family (npokb:1067)");
const plain = byId["npokb:1067"].properties.hasSomaLocatedIn;
check("soma location resolves", plain?.values.map((v) => v.label), ["dorsal root ganglion"]);
check("no combinator on a plain family", plain?.combinator, undefined);

// --- annotation allow-list ----------------------------------------------------
console.log("\nannotations (npokb:1007)");
const c1007 = byId["npokb:1007"];
check("atlas annotations are captured", c1007.annotations.atlasAnnotation.length > 0, true);
check("curator note is captured", c1007.annotations.curatorNotes.length, 1);

console.log("\nannotations (npokb:1067)");
const c1067 = byId["npokb:1067"];
check("data citation is captured", c1067.annotations.dataCitations.length, 1);
check("generated label is captured", typeof c1067.annotations.generatedLabel, "string");
check("temporary id is captured", Boolean(c1067.annotations.temporaryId), true);

// Annotations must stay OFF `properties`: the grid derives its filter facets from that object
// (getFacets), so leaking notes and ids in would add junk facets to the sidebar.
console.log("\nannotations do not leak into properties (grid facets)");
const leaked = cells.flatMap((c) =>
  Object.keys(c.properties).filter((k) => /atlas|curator|alert|genLabel|Temporary|mapsTo|assertedSub/i.test(k))
);
check("no annotation keys among properties", leaked, []);

// --- cross-nomenclature evidence ---------------------------------------------
// Evidence is derived from which relation carried the mapping, since the graph has no dedicated
// evidence predicate: assertedSubClassOf/subClassOf -> described, mapsTo -> inferred.
console.log("\nmapping evidence derivation (npokb:1007)");
const evidence = [...new Set(c1007.mappings.map((m) => m.evidence))].sort();
check("both evidence kinds are derived", evidence, ["described", "inferred"]);
check(
  "provenance is split out of the label",
  c1007.mappings.every((m) => !m.source || !m.source.includes("(")),
  true
);
// The table folds relations into evidence, but the graph draws each relation as its own edge, so
// every mapping must remember which key carried it.
check(
  "each mapping records the relation that carried it",
  c1007.mappings.map((m) => [m.ref.id, m.predicates]).sort(),
  [
    ["npokb:1014", ["TEMP:assertedSubClassOf"]],
    ["npokb:1037", ["TEMP:mapsTo"]],
    ["npokb:1074", ["TEMP:assertedSubClassOf"]],
    ["npokb:970", ["TEMP:mapsTo"]],
  ]
);

// --- relationship graph --------------------------------------------------------
// Edges run subject -> object: subclass-of leaves the cell and climbs into its superclass, and each
// cross-nomenclature relation is its own edge kind instead of everything collapsing into "asserted
// subclass of". The parent here is synthetic; buildRelationGraph only needs a CellTerm shape.
console.log("\nrelationship graph (npokb:1007)");
const linkTo = (term, secondary = false) => ({ term, secondary });
const graph = buildRelationGraph(c1007, { parents: [linkTo(byId["npokb:1067"])] }, DEFAULT_MAPPINGS);
const edgesOf = (kind) => graph.edges.filter((e) => e.kind === kind);
check(
  "subclass-of leaves the cell for its parent, pointing up",
  edgesOf("subClassOf").map((e) => [e.from, e.to, e.direction]),
  [["npokb:1007", "npokb:1067", "up"]]
);
check(
  "asserted subclass of draws only TEMP:assertedSubClassOf objects, ranked with the parents",
  edgesOf("assertedSubClassOf").map((e) => [e.to, e.direction]).sort(),
  [["npokb:1014", "up"], ["npokb:1074", "up"]]
);
check(
  "TEMP:mapsTo draws as its own edge kind, ranked with the children",
  edgesOf("mapsTo").map((e) => [e.to, e.direction]).sort(),
  [["npokb:1037", "down"], ["npokb:970", "down"]]
);
// A record the cell is both a subclass of and consistent with is drawn once per side, so each
// relation gets its own path instead of one crossing the graph to reach the other's box.
const superAndMapped = { id: "npokb:1037", curie: "npokb:1037", label: "DRG Rxfp1 (Krauter2025)", iri: "" };
const twice = buildRelationGraph(c1007, { parents: [linkTo(superAndMapped)] }, DEFAULT_MAPPINGS);
check(
  "a record related in both directions gets a box per side",
  twice.nodes.filter((n) => n.ref?.id === "npokb:1037").map((n) => n.id).sort(),
  ["npokb:1037", "npokb:1037::below"]
);
// One box per gene: the design's single comma-joined box truncated a 21-gene cell to its first
// three names. The genes are synthetic; the fixture's npokb:1007 expresses only one.
const genes = ["NCBIGene:59350", "NCBIGene:12310", "NCBIGene:20604"].map((id) => ({ id, curie: id, label: id, iri: "" }));
const expressing = {
  ...c1007,
  properties: {
    ...c1007.properties,
    hasNucleicAcidExpressionPhenotype: { ...c1007.properties.hasNucleicAcidExpressionPhenotype, values: genes },
  },
};
const perGene = buildRelationGraph(expressing, {}, DEFAULT_MAPPINGS);
check(
  "each expressed gene is its own navigable box on its own edge",
  perGene.edges
    .filter((e) => e.kind === "expresses")
    .map((e) => perGene.nodes.find((n) => n.id === e.to)?.ref?.id),
  genes.map((g) => g.id)
);
check(
  "a satellite box shows its term's curie under the label",
  perGene.edges
    .filter((e) => e.kind === "expresses")
    .map((e) => perGene.nodes.find((n) => n.id === e.to)?.subtitle),
  genes.map((g) => (g.label ? g.curie : undefined))
);
// A union is one claim: an edge per value would assert the cell is located in both.
const geneUnion = buildRelationGraph(
  {
    ...expressing,
    properties: {
      ...expressing.properties,
      hasNucleicAcidExpressionPhenotype: { ...expressing.properties.hasNucleicAcidExpressionPhenotype, combinator: "or" },
    },
  },
  {},
  DEFAULT_MAPPINGS
);
check(
  "a union of genes stays one box, worded with 'or'",
  geneUnion.edges
    .filter((e) => e.kind === "expresses")
    .map((e) => geneUnion.nodes.find((n) => n.id === e.to)?.label),
  [genes.map((g) => g.label).join(" or ")]
);
check(
  "a union box has no single curie to show",
  geneUnion.edges
    .filter((e) => e.kind === "expresses")
    .map((e) => geneUnion.nodes.find((n) => n.id === e.to)?.subtitle),
  [undefined]
);

// --- display metadata read from the ontology ---------------------------------
console.log("\npredicate display metadata");
check("displayLabel is read from the graph", predicateDisplay.hasSomaLocatedIn?.label, "Soma location");
check("displayLabel for taxon", predicateDisplay.hasInstanceInTaxon?.label, "Observed in");
check(
  "shortDefinition is read as the tooltip",
  typeof predicateDisplay.hasSomaLocatedIn?.description,
  "string"
);
check(
  "parsePredicateDisplay is callable on a raw graph",
  Boolean(parsePredicateDisplay(data["@graph"]).hasSomaLocatedIn),
  true
);

// --- deep-link predicates (the widgets' forward-compatible path) ---------------
// hasSPARCMap / hasNervoSensusLink / hasSPARCTranscriptomicsLink have **zero occurrences** in the
// shipped ontology, so a trim of it cannot cover them — hence this synthetic graph. Three widgets
// promise to light up "with no code change" once the backend emits the triple, and that promise
// only holds if the parser (a) matches the predicate whatever prefix it arrives under and (b) keeps
// it off `properties`, where every key becomes a facet option in the grid sidebar.
const linkGraph = {
  // Only what the cell type needs: `ilx:` stays undeclared on purpose (see below).
  "@context": { neurdf: "http://uri.interlex.org/tgbugs/uris/readable/neurdf/" },
  "@graph": [
    {
      "@id": "npokb:9001",
      "@type": ["owl:Class", "neurdf:Neuron"],
      "rdfs:label": "synthetic deep-link cell",
      "rdfs:subClassOf": [{ "@id": "ilxtr:NeuronPrecision" }],
      // One predicate per prefix form on purpose: a CURIE the file's @context does not define, the
      // readable `ilxtr:` CURIE, and the fully expanded IRI.
      "ilx:hasSPARCMap": [{ "@id": "https://maps.sparc.science/dataset/1" }],
      "ilxtr:hasNervoSensusLink": { "@id": "https://nervosensus.org/cell/9001" },
      "http://uri.interlex.org/tgbugs/uris/readable/hasSPARCTranscriptomicsLink": {
        "@id": "https://sparc.science/data?cell=9001",
      },
    },
  ],
};

console.log("\ndeep-link predicates (synthetic graph)");
const linked = parseNeurdf(linkGraph, "ilxtr:NeuronPrecision").cells[0];
check("the synthetic cell parses", linked?.curie, "npokb:9001");
check(
  "an `ilx:` CURIE lands on annotations",
  linked?.annotations.sparcMaps.map((r) => r.iri),
  ["https://maps.sparc.science/dataset/1"]
);
check(
  "an `ilxtr:` CURIE lands on annotations",
  linked?.annotations.nervoSensusLinks.map((r) => r.iri),
  ["https://nervosensus.org/cell/9001"]
);
check(
  "an expanded IRI lands on annotations",
  linked?.annotations.sparcTranscriptomicsLinks.map((r) => r.iri),
  ["https://sparc.science/data?cell=9001"]
);
check("deep links stay off properties", Object.keys(linked?.properties || {}), []);
// The bug this guards: the widgets used to look these up as `properties["ilx:has…"]`, a key the
// parser never writes, so they could not light up even with the triple present.
check("the Transcriptomic widget lights up on the link alone", hasTranscriptomicProfile(linked), true);

// An ontology a group assembles in InterLex comes back with generated prefix labels (`ns1:` for
// neurdf.ent, `ns2:` for neurdf.eqv), no `neurdf` prefix, and the cell type spelled out. Same
// IRIs, so it must parse to the same cells.
console.log("\nre-prefixed neurdf (generated labels)");
const relabel = new Map(
  Object.keys(data["@context"])
    .filter((prefix) => prefix.startsWith("neurdf."))
    .map((prefix, i) => [prefix, `ns${i + 1}`])
);
const relabelKey = (key) => {
  const at = key.indexOf(":");
  return at > 0 && relabel.has(key.slice(0, at)) ? `${relabel.get(key.slice(0, at))}${key.slice(at)}` : key;
};
const neurdfBase = data["@context"].neurdf;
const reprefixed = {
  "@context": Object.fromEntries(
    Object.entries(data["@context"])
      .filter(([prefix]) => prefix !== "neurdf")
      .map(([prefix, base]) => [relabel.get(prefix) || prefix, base])
  ),
  "@graph": data["@graph"].map((node) =>
    Object.fromEntries(
      Object.entries(node).map(([key, value]) => [
        relabelKey(key),
        key === "@type"
          ? [value].flat().map((t) => t.replace(/^neurdf:/, neurdfBase))
          : value,
      ])
    )
  ),
};
check("the fixture declares neurdf predicate families to relabel", relabel.size > 0, true);
const reparsed = parseNeurdf(reprefixed, "ilxtr:NeuronPrecision");
// The types are the one thing that reads differently: with no `neurdf` prefix, the neurdf type
// compacts under the next prefix that covers it.
const withoutTypes = (list) => list.map(({ rdfTypes, ...rest }) => rest);
check(
  "the same cells, properties and hierarchy come out",
  { c: withoutTypes(reparsed.cells), h: reparsed.hierarchy },
  { c: withoutTypes(cells), h: parseNeurdf(data, "ilxtr:NeuronPrecision").hierarchy }
);
check(
  "the neurdf type is still listed, under the prefix the file does declare",
  reparsed.cells[0].rdfTypes.slice().sort(),
  ["ilxtr:neurdf/Neuron", "owl:Class"]
);

console.log("\nno root class (a group's own ontology)");
const unrooted = parseNeurdf(data, "");
const subClassParents = (id) =>
  [data["@graph"].find((n) => n["@id"] === id)?.["rdfs:subClassOf"] ?? []].flat().map((r) => r?.["@id"]);
check(
  "every neuron is in scope, not only the ones under a root class",
  unrooted.cells.length,
  data["@graph"].filter((n) => [n["@type"]].flat().includes("neurdf:Neuron")).length
);
// The document scopes the terms but is not their superclass, so it is no row of the tree.
check(
  "the ontology document is not a row",
  JSON.stringify(unrooted.hierarchy).includes(JSON.stringify(meta.iri)),
  false
);
check(
  "the roots are the cells with no parent among them",
  unrooted.hierarchy.length > 0 &&
    unrooted.hierarchy.every(
      (n) => !subClassParents(n.termId).some((p) => cells.some((c) => c.id === p))
    ),
  true
);

// --- several superclasses -------------------------------------------------------
// The fixture's three cells have one parent each, so the DAG case is synthetic. A and B are top
// level and C is under A; D is under B (depth 1) and C (depth 2), E under A and B (a tie).
console.log("\nseveral superclasses (synthetic graph)");
const dagCell = (id, label, parents) => ({
  "@id": id,
  "@type": ["owl:Class", "neurdf:Neuron"],
  "rdfs:label": label,
  "rdfs:subClassOf": parents.map((p) => ({ "@id": p })),
});
const dag = parseNeurdf(
  {
    "@context": { neurdf: "http://uri.interlex.org/tgbugs/uris/readable/neurdf/" },
    "@graph": [
      dagCell("ex:A", "Alpha", []),
      dagCell("ex:B", "Beta", []),
      dagCell("ex:C", "Gamma", ["ex:A"]),
      dagCell("ex:D", "Delta", ["ex:B", "ex:C"]),
      dagCell("ex:E", "Epsilon", ["ex:A", "ex:B"]),
      dagCell("ex:F", "Zeta", ["ex:D"]),
    ],
  },
  ""
);
const rows = [];
const walkRows = (nodes, parent) =>
  nodes.forEach((n) => {
    rows.push({ term: n.termId, parent, secondary: Boolean(n.secondary), kids: n.children.length });
    walkRows(n.children, n.termId);
  });
walkRows(dag.hierarchy);
const rowsOf = (term) => rows.filter((r) => r.term === term);
check("every class has exactly one own row", ["ex:A", "ex:B", "ex:C", "ex:D", "ex:E", "ex:F"].map((t) => rowsOf(t).filter((r) => !r.secondary).length), [1, 1, 1, 1, 1, 1]);
check("the parent closest to the root is the primary one", rowsOf("ex:D").filter((r) => !r.secondary).map((r) => r.parent), ["ex:B"]);
check("the deeper parent gets an asterisked leaf", rowsOf("ex:D").filter((r) => r.secondary).map((r) => [r.parent, r.kids]), [["ex:C", 0]]);
check("a tie goes to the parent drawn first", rowsOf("ex:E").filter((r) => !r.secondary).map((r) => r.parent), ["ex:A"]);
check("a subtree is drawn once, under the own row", rowsOf("ex:F").map((r) => [r.parent, r.secondary]), [["ex:D", false]]);
check("the asterisked leaf names the primary parent", dag.hierarchy.find((n) => n.termId === "ex:A").children.find((n) => n.termId === "ex:C").children.find((n) => n.termId === "ex:D")?.primaryParentLabel, "Beta");
check("the primary path runs through the primary parent", primaryPath(dag.hierarchy, "ex:D")?.map((n) => n.termId), ["ex:B", "ex:D"]);
check(
  "the superclass view draws every parent, the primary chain first and the further one asterisked",
  JSON.stringify(superclassTree(dag.hierarchy, "ex:D"), ["termId", "secondary", "children"]),
  JSON.stringify(
    [
      { termId: "ex:B", children: [{ termId: "ex:D", children: [] }] },
      { termId: "ex:A", children: [{ termId: "ex:C", children: [{ termId: "ex:D", secondary: true, children: [] }] }] },
    ],
    ["termId", "secondary", "children"]
  )
);
const dagData = { cells: dag.cells, hierarchy: dag.hierarchy };
const dagCellD = dag.cells.find((c) => c.id === "ex:D");
const neighboursOfD = hierarchyNeighbours(dagData, dagCellD);
check(
  "the graph's parents are the tree's, the primary one first and the other asterisked",
  neighboursOfD.parents.map((l) => [l.term.id, l.secondary]),
  [["ex:B", false], ["ex:C", true]]
);
check(
  "a child filed elsewhere is asterisked from its other parent too",
  hierarchyNeighbours(dagData, dag.cells.find((c) => c.id === "ex:C")).children.map((l) => [l.term.id, l.secondary]),
  [["ex:D", true]]
);
const dGraph = buildRelationGraph(dagCellD, neighboursOfD, DEFAULT_MAPPINGS);
check(
  "the graph marks the further parent, and only it",
  dGraph.nodes.filter((n) => n.secondary).map((n) => n.id),
  ["ex:C"]
);
check(
  "the Overview's superclass tree is the same rows",
  JSON.stringify(ontologyHierarchy(dag, "ex:D").treeSuperclasses, ["iri", "children"]),
  JSON.stringify(superclassTree(dag.hierarchy, "ex:D"), ["curie", "children"]).replaceAll('"curie"', '"iri"')
);
check("…and its children tree starts at the own row", ontologyHierarchy(dag, "ex:D").treeChildren.map((n) => n.children.length), [1]);
// A configured root class is a real superclass: a row of the tree, and so a parent in the graph.
const rooted = parseNeurdf(data, "ilxtr:NeuronPrecision");
const topLevel = rooted.cells.find((c) => rooted.hierarchy[0].children.some((n) => n.termId === c.id));
check(
  "a configured root class is the graph parent of a top-level cell",
  hierarchyNeighbours(rooted, topLevel).parents.map((l) => [l.term.id, l.secondary]),
  [["ilxtr:NeuronPrecision", false]]
);

// --- every term, whatever its type (Browse) -------------------------------------
// The root restriction and the neurdf typing decide what the grid shows, never what the ontology
// is said to contain.
console.log("\nevery declared term is listed");
const declared = data["@graph"].filter(
  (n) => n["@type"] && !String(n["@id"]).startsWith("_:") && ![n["@type"]].flat().includes("owl:Ontology")
);
check("one term per typed, named node", unrooted.terms.length, declared.length);
check("the root restriction does not narrow them", rooted.terms.length, unrooted.terms.length);
check(
  "every rdf:type is kept, the neurdf marker included",
  rooted.terms.find((t) => t.id === "npokb:1067").rdfTypes.slice().sort(),
  ["neurdf:Neuron", "owl:Class"]
);
const declaredTypeCounts = declared.reduce((counts, n) => {
  for (const type of [n["@type"]].flat()) counts[type] = (counts[type] || 0) + 1;
  return counts;
}, {});
check(
  "the type list counts each distinct type",
  termTypeCounts(unrooted.terms).map(({ type, count }) => [type, count]).sort(),
  Object.entries(declaredTypeCounts).sort()
);
check(
  "…the most used first",
  termTypeCounts(unrooted.terms)[0].type,
  "owl:ObjectProperty"
);
check(
  "picking a type keeps only its terms",
  termsOfType(unrooted.terms, "owl:ObjectProperty").every((t) => t.rdfTypes.includes("owl:ObjectProperty")),
  true
);
check(
  "a property is placed by subPropertyOf, anything else by subClassOf",
  [...new Set(unrooted.terms.map((t) => `${t.rdfTypes.some((x) => /Property$/.test(x))}:${t.relation}`))].sort(),
  ["false:subClassOf", "true:subPropertyOf"]
);
check("both hierarchies are offered", relationsIn(unrooted.terms), ["subClassOf", "subPropertyOf"]);
check(
  "one type's terms offer only the hierarchy that places them",
  relationsIn(termsOfType(unrooted.terms, "owl:ObjectProperty")),
  ["subPropertyOf"]
);

// Two hierarchies over one synthetic ontology: classes whose parent lives elsewhere, a pair of
// classes a reasoner made each other's subclass, an individual, and a property chain.
console.log("\nhierarchies per relation (synthetic graph)");
const mixed = parseNeurdf(
  {
    "@context": { owl: "http://www.w3.org/2002/07/owl#", ex: "https://example.org/" },
    "@graph": [
      { "@id": "ex:onto", "@type": "owl:Ontology" },
      { "@id": "ex:Organ", "@type": "owl:Class", "rdfs:label": "organ", "rdfs:subClassOf": { "@id": "ex:Elsewhere" } },
      { "@id": "ex:Heart", "@type": "owl:Class", "rdfs:label": "heart", "rdfs:subClassOf": [{ "@id": "ex:Organ" }, { "@id": "_:b0" }] },
      { "@id": "ex:Same1", "@type": "owl:Class", "rdfs:label": "alias one", "rdfs:subClassOf": { "@id": "ex:Same2" } },
      { "@id": "ex:Same2", "@type": "owl:Class", "rdfs:label": "alias two", "rdfs:subClassOf": { "@id": "ex:Same1" } },
      { "@id": "ex:thisHeart", "@type": ["owl:NamedIndividual", "ex:Heart"], "rdfs:label": "this heart" },
      { "@id": "ex:partOf", "@type": ["owl:ObjectProperty", "owl:TransitiveProperty"], "rdfs:label": "part of" },
      { "@id": "ex:properPartOf", "@type": "owl:ObjectProperty", "rdfs:label": "proper part of", "rdfs:subPropertyOf": { "@id": "ex:partOf" } },
      { "@id": "ex:note", "@type": "owl:AnnotationProperty", "rdfs:subPropertyOf": { "@id": "rdfs:comment" } },
      { "@id": "ex:Elsewhere", "rdfs:label": "only mentioned" },
      { "@id": "_:b0", "@type": "owl:Restriction" },
    ],
  },
  ""
);
const outline = (nodes) => nodes.map((n) => [n.termId, ...(n.secondary ? ["*"] : []), outline(n.children)]);
check(
  "the ontology document, blank nodes and merely mentioned nodes are not terms",
  mixed.terms.map((t) => t.id).sort(),
  ["ex:Heart", "ex:Organ", "ex:Same1", "ex:Same2", "ex:note", "ex:partOf", "ex:properPartOf", "ex:thisHeart"]
);
check("an ontology with no neurdf-typed record and no root class has no cells", mixed.cells.length, 0);
check("…and opens on its terms instead of the grid", landingTab(mixed), "browse");
check("an ontology with no terms opens on its header", landingTab({ cells: [], terms: [] }), "specification");
check("an ontology with cells opens on the grid", landingTab(unrooted), "");
const classTree = relationHierarchy(mixed.terms, "subClassOf");
check(
  "classes and individuals hang off subClassOf; a parent outside the ontology leaves a top-level term",
  outline(classTree.roots),
  [
    ["ex:Same1", [["ex:Same2", [["ex:Same1", "*", []]]]]],
    ["ex:Organ", [["ex:Heart", []]]],
    ["ex:thisHeart", []],
  ]
);
check(
  "properties hang off subPropertyOf, in a hierarchy of their own",
  outline(relationHierarchy(mixed.terms, "subPropertyOf").roots),
  [["ex:note", []], ["ex:partOf", [["ex:properPartOf", []]]]]
);
check(
  "narrowing to a type re-roots the terms whose parents it filtered out",
  outline(buildHierarchy(mixed.terms.filter((t) => t.id === "ex:Heart" || t.id === "ex:thisHeart"))),
  [["ex:Heart", []], ["ex:thisHeart", []]]
);
check(
  "reading down from a term lists it and what is under it",
  scopedTerms(classTree.terms, classTree.roots, "ex:Organ", SUBCLASSES).map((t) => t.id).sort(),
  ["ex:Heart", "ex:Organ"]
);
check(
  "reading up lists only what is above it",
  scopedTerms(classTree.terms, classTree.roots, "ex:Heart", SUPERCLASSES).map((t) => t.id),
  ["ex:Organ"]
);

// --- the root class named by the ontology's header --------------------------------
// No served ontology names one yet, hence a synthetic graph. The header spells the class out while
// the links to it use its curie, and nothing here is typed neurdf: descending from the root is
// what makes a class a cell.
console.log("\nroot class named by the header (synthetic graph)");
const headerRooted = (extraHeader = {}, configuredRoot = "") =>
  parseNeurdf(
    {
      "@context": { ex: "https://example.org/", ilxtr: "http://uri.interlex.org/tgbugs/uris/readable/" },
      "@graph": [
        { "@id": "ex:onto", "@type": "owl:Ontology", ...extraHeader },
        { "@id": "ex:Cell", "@type": "owl:Class", "rdfs:label": "cell" },
        { "@id": "ex:Neuron", "@type": "owl:Class", "rdfs:label": "neuron", "rdfs:subClassOf": { "@id": "ex:Cell" } },
        { "@id": "ex:Purkinje", "@type": "owl:Class", "rdfs:label": "Purkinje cell", "rdfs:subClassOf": { "@id": "ex:Neuron" } },
        { "@id": "ex:Liver", "@type": "owl:Class", "rdfs:label": "liver" },
        { "@id": "ex:hasPart", "@type": "owl:ObjectProperty", "rdfs:subPropertyOf": { "@id": "ex:Cell" } },
      ],
    },
    configuredRoot
  );
const byHeader = headerRooted({ "ilxtr:rootClass": { "@id": "https://example.org/Cell" } });
check("the root is read off the header, in the graph's own spelling", byHeader.rootClasses.map((r) => r.id), ["ex:Cell"]);
check(
  "the cells are the classes that descend from it, however far down",
  byHeader.cells.map((c) => c.id).sort(),
  ["ex:Neuron", "ex:Purkinje"]
);
check("every term is still listed", byHeader.terms.length, 5);
check("the root heads the cells' hierarchy", outline(byHeader.hierarchy), [["ex:Cell", [["ex:Neuron", [["ex:Purkinje", []]]]]]]);
check(
  "OBO's root-term annotation is read the same way",
  headerRooted({ "IAO:0000700": { "@id": "ex:Neuron" } }).cells.map((c) => c.id),
  ["ex:Purkinje"]
);
check(
  "the header outranks the root configured for the ontology",
  headerRooted({ "ilxtr:rootClass": { "@id": "ex:Neuron" } }, "ex:Cell").cells.map((c) => c.id),
  ["ex:Purkinje"]
);
check(
  "a configured root still applies to a header naming none",
  headerRooted({}, "ex:Neuron").cells.map((c) => c.id),
  ["ex:Purkinje"]
);
check("with neither, a file without neurdf typing has no cells", headerRooted().cells.length, 0);

// --- the Cell Card's fallback for a cell without neurdf ---------------------------
// The fixture is trimmed of its blank nodes, so the OWL expansion is synthetic, in the shapes the
// full file writes: a plain restriction, a filler wrapped in "part of", a union of restrictions on
// one property, a complement, and an entailed restriction under rdfs:subClassOf.
console.log("\nOWL class expressions for a cell without neurdf (synthetic graph)");
const restriction = (id, property, filler) => ({
  "@id": id,
  "@type": "owl:Restriction",
  "owl:onProperty": { "@id": property },
  "owl:someValuesFrom": { "@id": filler },
});
const owlCell = parseNeurdf(
  {
    "@context": { ilxtr: "http://uri.interlex.org/tgbugs/uris/readable/", ex: "https://example.org/" },
    "@graph": [
      { "@id": "ex:onto", "@type": "owl:Ontology", "ilxtr:rootClass": { "@id": "ex:Neuron" } },
      {
        "@id": "ex:N1",
        "@type": "owl:Class",
        "ilxtr:origLocalLabel": "release label",
        "ilxtr:localLabel": "local label",
        "rdfs:label": "generated label",
        "owl:equivalentClass": { "@id": "_:eq" },
        "rdfs:subClassOf": [{ "@id": "ex:Neuron" }, { "@id": "_:taxon" }],
      },
      { "@id": "ex:N2", "@type": "owl:Class", "ilxtr:localLabel": "local label", "rdfs:label": "generated label", "rdfs:subClassOf": { "@id": "ex:Neuron" } },
      {
        "@id": "_:eq",
        "@type": "owl:Class",
        "owl:intersectionOf": { "@list": [{ "@id": "ex:Neuron" }, { "@id": "_:axon" }, { "@id": "_:soma" }, { "@id": "_:not" }] },
      },
      restriction("_:axon", "ilxtr:hasAxonPhenotype", "ex:TypeC"),
      { "@id": "_:soma", "@type": "owl:Class", "owl:unionOf": { "@list": [{ "@id": "_:somaA" }, { "@id": "_:somaB" }] } },
      restriction("_:somaA", "ilxtr:hasSomaLocatedIn", "_:partA"),
      restriction("_:somaB", "ilxtr:hasSomaLocatedIn", "_:partB"),
      restriction("_:partA", "ex:partOf", "ex:DRG"),
      restriction("_:partB", "ex:partOf", "ex:TG"),
      { "@id": "_:not", "@type": "owl:Class", "owl:complementOf": { "@id": "_:spiny" } },
      restriction("_:spiny", "ilxtr:hasMorphologicalPhenotype", "ex:Spiny"),
      restriction("_:taxon", "ilxtr:hasInstanceInTaxon", "ex:Mouse"),
      { "@id": "ex:DRG", "rdfs:label": "dorsal root ganglion" },
    ],
  },
  ""
);
const n1 = owlCell.cells.find((c) => c.id === "ex:N1");
const flat = (prop) => prop && [prop.family, prop.combinator ?? null, prop.values.map((v) => v.id)];
check("a restriction reads as the property's value", flat(n1.properties.hasAxonPhenotype), ["eqv", null, ["ex:TypeC"]]);
check(
  "a union on one property keeps 'or', each filler cut down to the entity it ends in",
  flat(n1.properties.hasSomaLocatedIn),
  ["eqv", "or", ["ex:DRG", "ex:TG"]]
);
check("values resolve their labels from the graph", n1.properties.hasSomaLocatedIn.values[0].label, "dorsal root ganglion");
check("a complement lands on the negated phenotypes", flat(n1.negated.hasMorphologicalPhenotype), ["eqv", null, ["ex:Spiny"]]);
check("a restriction under subClassOf is entailed", flat(n1.properties.hasInstanceInTaxon), ["ent", null, ["ex:Mouse"]]);
check("the named superclass is not a phenotype", Object.keys(n1.properties).sort(), ["hasAxonPhenotype", "hasInstanceInTaxon", "hasSomaLocatedIn"]);
// The fixture's cells are typed neurdf and carry no blank nodes at all, so nothing but the flat
// predicates can have filled them: the fallback stays off wherever neurdf is available.
check("a neurdf-typed cell is read from its neurdf predicates", Boolean(byId["npokb:934"].properties.hasSomaLocatedIn), true);

console.log("\nterm labels");
check("ilxtr:origLocalLabel outranks ilxtr:localLabel", n1.label, "release label");
check("ilxtr:localLabel is still the fallback", owlCell.cells.find((c) => c.id === "ex:N2").label, "local label");

// The community link the spec names, `ilxtr:developmentCommunity`, has zero occurrences today, so
// how a curator will write it is unknown — and every *other* link predicate in this ontology is an
// `xsd:anyURI` literal, not a reference. Reading only `@id` would hide the breadcrumb button on the
// shape the spec's own predicate is most likely to arrive in.
console.log("\ncommunity link authoring shapes (synthetic graph)");
const communityMeta = (object) =>
  parseNeurdf(
    {
      "@graph": [
        {
          "@id": "https://example.org/ontology.ttl",
          "@type": "owl:Ontology",
          "ilxtr:developmentCommunity": object,
        },
      ],
    },
    "ilxtr:NeuronPrecision"
  ).meta.communityLink;
check("a reference resolves", communityMeta({ "@id": "https://precision.example.org" }), "https://precision.example.org");
check("an anyURI literal resolves", communityMeta("https://precision.example.org"), "https://precision.example.org");
check(
  "a typed literal resolves",
  communityMeta({ "@value": "https://precision.example.org", "@type": "xsd:anyURI" }),
  "https://precision.example.org"
);
// An ontology that names no community still gets a link: the configured fallback community.
check(
  "an ontology asserting none falls back to the configured community",
  parseNeurdf({ "@graph": [] }, "ilxtr:NeuronPrecision").meta.communityLink,
  DEFAULT_MAPPINGS.fields.ontologyCommunityLinkFallback
);

// --- NervoSensus deep link -----------------------------------------------------
// The Interactive Cell Grouping widget is unconditional (NervoSensus is one app, not per-cell
// data), so what needs pinning is the *precision* of the link it builds.
console.log("\nNervoSensus deep link");

// A curator-supplied per-cell link outranks anything inferred.
check("a curated hasNervoSensusLink wins", buildNervoSensusLink(linked).href, "https://nervosensus.org/cell/9001");
check("and counts as precise", buildNervoSensusLink(linked).precise, true);

// Our atlas annotations carry a dataset suffix the app's keys do not, so it has to be dropped —
// this is what makes the link open the exact cell for 48 of the 161 Precision cells.
check(
  "the dataset suffix is stripped off the atlas annotation",
  atlasCellKey({ annotations: { atlasAnnotation: ["A-PEP.SCGN/ADRA2C:U19_HMS"] } }),
  "A-PEP.SCGN/ADRA2C"
);

const atlasLink = buildNervoSensusLink(c1007);
check("an atlas annotation yields a precise link", atlasLink.precise, true);
check(
  "…carrying atlasannotation",
  new URL(atlasLink.href).searchParams.get("atlasannotation"),
  atlasCellKey(c1007)
);

// Without an atlas annotation the link degrades to the app's card filters, mapped from the
// ontology's prose labels onto the slugs the app's <select> options actually use.
const filtered = buildNervoSensusLink(c1067);
const params = new URL(filtered.href).searchParams;
check("a cell without one is not precise", filtered.precise, false);
check("species label maps to the app's value", params.get("species"), "mouse");
check("soma label maps to the app's value", params.get("location"), "soma_drg");
check("axon label maps to the app's value", params.get("axon"), "fiber_c");
// npokb:1067's first marker gene resolves to the symbol "Mrgpra3"; an unlabelled gene would be a
// CURIE, which the app has no filter option for and so must be omitted.
check("a resolved gene symbol is passed", params.get("gene"), "Mrgpra3");
check(
  "an unlabelled gene (CURIE) is not passed as a gene filter",
  new URL(
    buildNervoSensusLink({
      properties: { hasNucleicAcidExpressionPhenotype: { values: [{ label: "NCBIGene:667742" }] } },
    }).href
  ).searchParams.get("gene"),
  null
);
// A bare cell still gets a usable link — the widget renders for every cell.
check(
  "a cell with nothing mappable still links to the app",
  buildNervoSensusLink({}).href.startsWith("https://nervosensus.netlify.app/"),
  true
);

// --- literature citations (#187) ----------------------------------------------
// Every Precision cell cites a DOI, and the shipped graph has no node for any of them — so today
// each source must read as its whole DOI, never the last path segment ("sciadv.adj9173") that the
// generic compaction used to leave behind.
console.log("\nliterature citations (#187)");
const [source934] = byId["npokb:934"].sources;
check(
  "a DOI compacts to doi:<the whole DOI> and still links to doi.org",
  { label: source934.label, curie: source934.curie, iri: source934.iri },
  {
    label: "doi:10.1126/sciadv.adj9173",
    curie: "doi:10.1126/sciadv.adj9173",
    iri: "https://doi.org/10.1126/sciadv.adj9173",
  }
);
check(
  "the source facet offers the same label",
  buildFacets(cells, ["source"], {})[0]?.values.map((v) => v.label).sort(),
  ["doi:10.1016/j.cell.2024.02.006", "doi:10.1101/2025.11.05.686654", "doi:10.1126/sciadv.adj9173"]
);

// Filters (and the grid URL) key values by compactId. JSON-LD compaction leaves an IRI whole when
// its prefix ends in `_`, so the file spells NCBITaxon/UBERON values as IRIs and MBA/NCBIGene ones
// as curies; the key must not depend on which.
console.log("\nfacet keys are compact ids");
const prefixes = contextPrefixes(data["@context"]);
const facetKeys = (localName) =>
  buildFacets(cells, [localName], {})[0]?.values.map((v) => v.key).sort();
check("an IRI under a `_` prefix compacts through the @context", facetKeys("hasInstanceInTaxon"), [
  "NCBITaxon:10090",
  "NCBITaxon:10141",
  "NCBITaxon:9544",
  "NCBITaxon:9606",
]);
check(
  "a curie stays as written",
  toCompactId("NCBIGene:233222", prefixes),
  "NCBIGene:233222"
);
check("a DOI keys as doi:<the whole DOI>", facetKeys("source"), [
  "doi:10.1016/j.cell.2024.02.006",
  "doi:10.1101/2025.11.05.686654",
  "doi:10.1126/sciadv.adj9173",
]);
check(
  "an IRI no prefix covers stays whole, not its ambiguous tail",
  toCompactId("http://uri.interlex.org/composer/uris/set/pain1/10", prefixes),
  "http://uri.interlex.org/composer/uris/set/pain1/10"
);

// Tom will put a `skos:prefLabel` (the short citation, as it should read) and a `dc:title` on every
// DOI, but neither is upstream yet, hence a synthetic graph.
const DOI = "https://doi.org/10.1126/sciadv.adj9173";
const citingGraph = (work, context = {}) => ({
  "@context": { neurdf: "http://uri.interlex.org/tgbugs/uris/readable/neurdf/", ...context },
  "@graph": [
    {
      "@id": "npokb:9002",
      "@type": ["owl:Class", "neurdf:Neuron"],
      "rdfs:label": "synthetic cited cell",
      "rdfs:subClassOf": [{ "@id": "ilxtr:NeuronPrecision" }],
      "ilxtr:literatureCitation": { "@id": DOI },
    },
    ...(work ? [{ "@id": DOI, ...work }] : []),
  ],
});
const sourceOf = (work, context) =>
  parseNeurdf(citingGraph(work, context), "ilxtr:NeuronPrecision").cells[0]?.sources[0];
const TITLE = "Spatial transcriptomics of dorsal root ganglia";
const described = sourceOf({ "skos:prefLabel": "Bhuiyan et al., 2024", "dc:title": TITLE });
check("a described work is labelled by its skos:prefLabel, verbatim", described?.label, "Bhuiyan et al., 2024");
check("…keeping the DOI as its curie", described?.curie, "doi:10.1126/sciadv.adj9173");
check("…with its title alongside for the Source Publication widget", described?.title, TITLE);
check(
  "a title alone does not become the label, as the term title chain would make it",
  sourceOf({ "dc:title": TITLE })?.label,
  "doi:10.1126/sciadv.adj9173"
);
// Some cells in the wider graph cite a record rather than a paper (`mmset2cn:4`, which has a label).
check(
  "a cited record keeps its own label",
  sourceOf({ "rdfs:label": "otic ganglion statement" })?.label,
  "otic ganglion statement"
);
check(
  "the short citation outranks a record's own label",
  sourceOf({ "rdfs:label": "otic ganglion statement", "skos:prefLabel": "Bhuiyan et al., 2024" })?.label,
  "Bhuiyan et al., 2024"
);
check(
  "a DOI prefix the file declares wins over the built-in doi: form",
  sourceOf(undefined, { DOI: "https://doi.org/" })?.curie,
  "DOI:10.1126/sciadv.adj9173"
);

// --- runtime mappings ---------------------------------------------------------
// The shipped configuration file and the built-in fallback must stay the same document: the
// fallback exists so that a failed fetch renders what the file would have, and that guarantee is
// only worth anything if nobody edits one without the other.
console.log("\nmappings document");
const shipped = JSON.parse(
  readFileSync(join(here, "../../../public/config/cell-card-mappings.json"), "utf8")
);
check(
  "public/config/cell-card-mappings.json resolves to DEFAULT_MAPPINGS",
  resolveMappings(shipped, "precision"),
  DEFAULT_MAPPINGS
);

// Rebinding a field moves where the model reads from, without changing the model's shape.
const rebound = resolveMappings(
  {
    fields: {
      title: ["ilxtr:genLabel", "rdfs:label"],
      description: ["ilxtr:curatorNote"],
      literalProperties: [],
    },
  },
  "precision"
).fields;
const rebuilt = parseNeurdf(data, "ilxtr:NeuronPrecision", rebound);
const rebuilt1067 = rebuilt.cells.find((c) => c.id === "npokb:1067");
check(
  "a rebound title reads the other annotation",
  rebuilt1067.label,
  byId["npokb:1067"].annotations.generatedLabel
);
check("…and the default did not", byId["npokb:1067"].label !== rebuilt1067.label, true);
check("a rebound description follows too", rebuilt1067.definition, undefined);
check(
  "dropping a literal property drops it from `properties`",
  "neurondmBaseClass" in rebuilt1067.properties,
  false
);
check("while the rest of the model is untouched", rebuilt.cells.length, cells.length);

// --- qualified genes (#200) ----------------------------------------------------
// npokb:1011 states its genes only as intersections of a modifier and a gene — one @list per pair —
// under neurdf.eqv.io:hasExpressionPhenotype. Flattened, "Higher" and the gene were two unrelated
// values, and nothing was a marker gene. npokb:44-style plain genes sit under the same predicate
// beside non-gene receptor classes; negated assertions must stay out of the marker genes.
const modifierData = structuredClone(data);
const ref = (id) => ({ "@id": id });
modifierData["@graph"].push(
  {
    "@id": "npokb:9001",
    "@type": ["neurdf:Neuron", "owl:Class"],
    "rdfs:label": "Qualified genes",
    "rdfs:subClassOf": [ref("ilxtr:NeuronPrecision")],
    "neurdf.eqv.io:hasExpressionPhenotype": [
      { "@list": [ref("ilxtr:HigherExpression"), ref("NCBIGene:4916")] },
      { "@list": [ref("ilxtr:LowerExpression"), ref("NCBIGene:4915")] },
    ],
    "neurdf.eqv:hasExpressionPhenotype": [ref("NCBIGene:22784"), ref("ilxtr:GABAReceptor")],
    "neurdf.eqv.neg:hasExpressionPhenotype": ref("NCBIGene:4917"),
  },
  { "@id": "ilxtr:HigherExpression", "rdfs:label": "Higher" },
  { "@id": "ilxtr:LowerExpression", "rdfs:label": "Lower" },
  { "@id": "NCBIGene:4916", "rdfs:label": "NTRK2" },
  { "@id": "NCBIGene:4915", "rdfs:label": "NTRK1" }
);
const qualifiedCell = parseNeurdf(modifierData, "ilxtr:NeuronPrecision").cells.find(
  (c) => c.id === "npokb:9001"
);
console.log("\nqualified genes (npokb:9001)");
const expressed = qualifiedCell.properties.hasExpressionPhenotype.values;
check(
  "each modifier travels with its gene instead of standing as a value",
  expressed.filter((v) => v.qualifier).map((v) => [v.label, v.qualifier.label]),
  [
    ["NTRK2", "Higher"],
    ["NTRK1", "Lower"],
  ]
);
check(
  "no modifier is a value of its own",
  expressed.map((v) => v.id),
  ["NCBIGene:4916", "NCBIGene:4915", "NCBIGene:22784", "ilxtr:GABAReceptor"]
);
check(
  "the genes are the cell's marker genes, a plain gene included, a receptor class and a negated gene not",
  qualifiedCell.properties.hasNucleicAcidExpressionPhenotype.values.map((v) => v.id),
  ["NCBIGene:4916", "NCBIGene:4915", "NCBIGene:22784"]
);
check(
  "the graph draws each gene once, worded with its modifier",
  buildRelationGraph(qualifiedCell, {}, resolveMappings(shipped, "precision"))
    .nodes.filter((n) => n.id.includes("::expresses::"))
    .map((n) => n.label),
  ["NTRK2 (Higher)", "NTRK1 (Lower)", "NCBIGene:22784", "ilxtr:GABAReceptor"]
);

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);

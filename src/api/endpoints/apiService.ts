import { createPostRequest, createGetRequest } from "./apiActions";
import { API_CONFIG } from "../../config";
import termParser from "../../parsers/termParser";
import { jsonldToTriplesAndEdges, PART_OF_IRI } from '../../parsers/hierarchies-parser'
import { buildPredicateGroupsForFocus } from "../../parsers/predicateParser";
import versionToTerm from "../../parsers/variantParser";
import { isDnsTermSlug, termUriMappingPath } from "../../components/CellCards/config/gridConfig";
import { resolveDisplayText } from "../../configuration/displayPredicates";
import { extractIlxId } from "../../configuration/predicateConfig";
import { contextPrefixes, toIri } from "../../parsers/neurdfParser";
import { readableErrorMessage } from "../errorMessage";

// Error enriched with the queried URL + the backend's message, so the UI can
// show a meaningful dialog instead of a bare "HTTP 404".
export interface ApiRequestError extends Error {
  url?: string;
  status?: number;
  body?: string;
}

const buildRequestError = async (resp: Response, url: string): Promise<ApiRequestError> => {
  let raw = "";
  try {
    raw = await resp.text();
  } catch {
    /* body not readable */
  }
  let message = readableErrorMessage(raw);
  if (message.length > 400) message = `${message.slice(0, 400)}…`;

  const err = new Error(`HTTP ${resp.status}`) as ApiRequestError;
  err.url = url;
  err.status = resp.status;
  err.body = message;
  return err;
};

export interface LoginRequest {
  username: string
  password: string
}

export interface RegisterRequest {
  username: string
  password: string
  firstName: string
  lastName: string
  email: string
  organization: string
}

interface ForgotPasswordReguest {
  username: string;
}

interface JsonLdResponse {
  '@graph'?: Array<Record<string, any>>;
}

const BASE_EXTENSION = "jsonld";

// Deduplicate concurrent GET fetches for the same URL.
// All callers that request the same in-flight URL share one network request.
const inflight = new Map<string, Promise<any>>();

const fetchOnce = (url: string, fetcher: () => Promise<any>): Promise<any> => {
  const existing = inflight.get(url);
  if (existing) return existing;
  const p = fetcher().finally(() => inflight.delete(url));
  inflight.set(url, p);
  return p;
};

export const login = createPostRequest<any, LoginRequest>(API_CONFIG.REAL_API.SIGNIN, { "Content-Type": "application/x-www-form-urlencoded" })

export const register = createPostRequest<any, RegisterRequest>(API_CONFIG.REAL_API.NEWUSER_ILX, { "Content-Type": "application/x-www-form-urlencoded" })


export const getUserSettings = (group: string) => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.USER_SETTINGS}`;
  return createGetRequest<any, any>(endpoint, "application/json")();
};

export const createNewOrganization = ({ group, data }: { group: string, data: any }) => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.CREATE_NEW_ORGANIZATION}`;
  return createPostRequest<any, any>(endpoint, { "Content-Type": "application/json" })(data);
};

export const getOrganizations = (group: string) => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.GET_ORGANIZATIONS}`;
  return createGetRequest<any, any>(endpoint, "application/json")();
};

export const getOrganizationsCuries = (group: string) => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.ORG_CURIES}`;
  return createGetRequest<any, any>(endpoint, "application/json")();
};

export const addOrganizationCuries = (group: string, curies: Record<string, string>) => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.ORG_CURIES}`;
  return createPostRequest<any, any>(endpoint, { "Content-Type": "application/json" })(curies);
};

export const getOrganizationsTerms = (group: string) => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.ORG_TERMS}`;
  return createGetRequest<any, any>(endpoint, "application/json")();
};

export const getOrganizationsOntologies = (group: string) => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.ORG_ONTOLOGIES}`;
  return createGetRequest<any, any>(endpoint, "application/json")();
};

// The spec PATCH only accepts an InterLex record under its base IRI on the reference host: any
// other host, or the owning group in place of `base`, is rejected with a 422. Every other term is
// a member under the IRI its ontology assigns it (its CURIE expanded through that ontology's
// @context). A route slug such as `npokb_14` is neither, and must never be turned into one.
const ontologyMemberIri = (termIdOrIri: string): string | null => {
  const ilxId = extractIlxId(termIdOrIri);
  if (ilxId) return `${API_CONFIG.INTERLEX_URL}/base/${ilxId}`;
  return /^https?:\/\//i.test(termIdOrIri) ? termIdOrIri : null;
};

// Members are compared in the form they are added under, so an InterLex record matches whichever
// host or group it was read from, and any other term matches only its own IRI.
export const isOntologyMember = (memberIris: string[] | undefined, termIdOrIri: string | undefined): boolean => {
  const memberIri = termIdOrIri ? ontologyMemberIri(termIdOrIri) : null;
  return !!memberIri && (memberIris || []).includes(memberIri);
};

/**
 * Fetch an ontology spec (JSON-LD) and return its members' IRIs, in the form `isOntologyMember`
 * compares. Hits the real backend endpoint - returns [] on any error/404 so callers stay
 * resilient while the backend implementation is completed.
 */
export const getOntologyTerms = async (ontologyUri: string): Promise<string[]> => {
  if (!ontologyUri) return [];

  const url = ontologyUri.replace(API_CONFIG.INTERLEX_URL, API_CONFIG.BASE_URL);

  try {
    const resp = await fetch(url, {
      headers: { Accept: "application/ld+json, application/json" },
      credentials: "include",
    });
    if (!resp.ok) {
      console.warn(`getOntologyTerms: ${resp.status} for ${url}`);
      return [];
    }
    const jsonld = await resp.json();
    const graph = Array.isArray(jsonld?.["@graph"]) ? jsonld["@graph"] : [];

    // A spec document is one node naming its members through include-subject, a single object
    // when there is one member; a built ontology lists them as nodes of its @graph.
    const specMembers = Object.entries(jsonld ?? {})
      .filter(([key]) => key.endsWith("include-subject"))
      .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
      .map((member: any) => (typeof member === "string" ? member : member?.["@id"]));
    const graphMembers = graph
      .filter((node: any) => node?.["@type"] !== "owl:Ontology")
      .map((node: any) => node?.["@id"]);

    // A member may be written compact (`npokb:14`); only the document's own @context can expand it.
    const prefixes = contextPrefixes(jsonld?.["@context"]);
    const memberIris = [...specMembers, ...graphMembers]
      .filter((id): id is string => typeof id === "string" && id !== "")
      .map((id) => ontologyMemberIri(toIri(id, prefixes) || id))
      .filter(Boolean) as string[];

    return Array.from(new Set(memberIris));
  } catch (error) {
    console.warn("getOntologyTerms failed:", error);
    return [];
  }
};

export const userLogout = (group: string) => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.LOGOUT}`;
  return createGetRequest<any, any>(endpoint, "application/json")();
};

export const changePassword = (group: string, data: { username: string; currentPassword: string; newPassword: string }) => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.PASSWORD_CHANGE}`;
  return createPostRequest<any, any>(endpoint, { "Content-Type": "application/x-www-form-urlencoded" })(data);
};

const TERM_FORMAT_MEDIA_TYPES: Record<string, string> = {
  jsonld: "application/ld+json",
  ttl: "text/turtle",
  n3: "text/n3",
  owl: "application/rdf+xml",
  csv: "text/csv",
};

// InterLex's record of an external term (`dns/{host}/{path}`) lives under a path that is also the
// app's route for its term page, so neither proxy forwards it: it is requested from the backend
// directly, which allows any origin (`Access-Control-Allow-Origin: *`) and therefore only requests
// without credentials.
const requestTermPath = (group: string, term: string, path: string, mediaType?: string): Promise<any> =>
  isDnsTermSlug(term)
    ? createGetRequest<any, any>(`${API_CONFIG.OLYMPIAN_GODS}/${group}/${term}${path}`, mediaType)(
        undefined,
        { withCredentials: false }
      )
    : createGetRequest<any, any>(`/${group}/${term}${path}`, mediaType)();

// An external term's document is served by content negotiation only: its path is the external
// IRI's own, so a format extension reads as part of that path and 404s.
const fetchTermDocument = (group: string, term: string, format: string): Promise<any> => {
  const negotiated = isDnsTermSlug(term);
  const path = negotiated ? "" : `.${format}`;
  const mediaType = negotiated ? TERM_FORMAT_MEDIA_TYPES[format] : "application/json";
  return fetchOnce(`/${group}/${term}${path} ${mediaType}`, () =>
    requestTermPath(group, term, path, mediaType)
  );
};

// Compacted JSON-LD only wraps its nodes in @graph when there is more than one: a term served
// alone (an external term InterLex holds nothing but a type for) is the document itself.
const termNode = (document: any): any => document?.['@graph']?.[0] ?? document;

export const getSelectedTermLabel = async (searchTerm: string, group: string = 'base'): Promise<{ label: string | undefined; actualGroup: string }> => {
  try {
    const response = await fetchTermDocument(group, searchTerm, BASE_EXTENSION);

    return {
      label: resolveDisplayText(termNode(response), 'termTitle'),
      actualGroup: group
    };
  } catch (err: any) {
    console.error(err.message);
    // If the request fails and we're not already trying 'base', try with 'base' as fallback
    if (group !== 'base') {
      try {
        const fallbackResponse: JsonLdResponse = await fetchTermDocument('base', searchTerm, BASE_EXTENSION);
        return {
          label: resolveDisplayText(termNode(fallbackResponse), 'termTitle'),
          actualGroup: 'base'
        };
      } catch (fallbackErr: any) {
        console.error('Fallback request also failed:', fallbackErr.message);
        return { label: undefined, actualGroup: group };
      }
    }
    return { label: undefined, actualGroup: group };
  }
};

// --- InterLex record mapping --------------------------------------------------------------
//
// A Precision cell is addressed by an external id (`npokb_991`), and the term API can only serve
// it once curation maps that id to an InterLex record. /{group}/uris/{prefix}/{id} is where the
// backend answers: 404 with "has not been mapped to an InterLex id" until it exists. Everything
// term-API-backed — Overview, Variants, Version history, Discussions — hangs off that answer, so
// it is probed once per group+slug and remembered for the session.
const recordMappingCache = new Map<string, Promise<boolean>>();

const probeUriMapping = async (path: string): Promise<boolean> => {
  // `redirect: manual` on purpose: a mapped id may answer with a redirect to the record on
  // another origin, and following it would fail the CORS check and read as "unmapped". A
  // redirect still says what we need to know — something is behind this id. The browser hands it
  // back opaque (type "opaqueredirect", status 0); Node reports the 3xx as-is.
  const response = await fetch(path, { credentials: 'include', redirect: 'manual' });
  return response.type === 'opaqueredirect' || response.ok
    || (response.status >= 300 && response.status < 400);
};

/** Is `slug` mapped to an InterLex record the term API can serve? */
export const hasInterLexRecord = (slug: string, group: string = 'base'): Promise<boolean> => {
  const path = termUriMappingPath(group, slug);
  const basePath = termUriMappingPath('base', slug);
  if (!path || !basePath) return Promise.resolve(false);

  const key = `${group}:${slug}`;
  if (!recordMappingCache.has(key)) {
    // Falls back to `base` exactly as getSelectedTermLabel does: a curated mapping lives there,
    // so a term viewed under another group is still addressable through it.
    const probe = probeUriMapping(path)
      .then(found => (found || group === 'base' ? found : probeUriMapping(basePath)))
      .catch(() => {
        // The probe itself failed (network error), not a confirmed "unmapped" answer from the
        // backend — drop the cache entry so the next call retries instead of the tabs staying
        // disabled for the rest of the session on a transient failure.
        recordMappingCache.delete(key);
        return false;
      });
    recordMappingCache.set(key, probe);
  }
  return recordMappingCache.get(key) as Promise<boolean>;
};

export const createNewEntity = async ({ group, data }: { group: string; data: any; session?: string }): Promise<{ termId: string | null; raw: string; status: number }> => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.CREATE_NEW_ENTITY}`;

  // Vite proxy converts 303 → 200 + JSON { location } so fetch can read the redirect target.
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    credentials: 'include',
  });

  const xRedirect = resp.headers.get('x-redirect-location');
  let raw = '';
  try { raw = await resp.text(); } catch { /* ignore */ }

  // Prefer the custom header set by the proxy
  const target = xRedirect || '';
  if (target) {
    const m = target.match(/((?:tmp|ilx)_\d+)/i);
    if (m) return { termId: m[1], raw: target, status: resp.status };
  }

  // Fallback: proxy sent JSON { location: "..." }
  try {
    const json = JSON.parse(raw);
    const loc: string = json?.location || '';
    const m = loc.match(/((?:tmp|ilx)_\d+)/i);
    if (m) return { termId: m[1], raw: loc, status: resp.status };
  } catch { /* not JSON */ }

  // Last resort: scan raw body for the ID pattern
  const hrefMatch = raw.match(/href="[^"]*\/((?:tmp|ilx)_\d+)[^"]*"/i);
  const textMatch = raw.match(/((?:tmp|ilx)_\d+)/i);
  const termId = hrefMatch ? hrefMatch[1] : (textMatch ? textMatch[1] : null);

  return { termId, raw, status: resp.status };
};

export const patchTermPredicates = async ({
  group,
  termId,
  add,
  del = [],
}: {
  group: string;
  termId: string;
  add: [string, string, { type: string; value: string }][];
  del?: any[];
}): Promise<{ ok: boolean }> => {
  const resp = await fetch(`/${group}/${termId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ add, del }),
  });
  return { ok: resp.ok };
};

export const createFork = async (
  groupname: string,
  termId: string,
  sourceGroup: string,
  termLabel: string
): Promise<{ ok: boolean; status: number }> => {
  const sourceIri = `${API_CONFIG.INTERLEX_URL}/${sourceGroup}/${termId}`;
  const synonymIri = "http://uri.interlex.org/base/readable/synonym";
  const resp = await fetch(`/${groupname}/${termId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      add: [[sourceIri, synonymIri, { type: "literal", value: termLabel }]],
      del: [],
    }),
  });
  return { ok: resp.ok, status: resp.status };
};

export const addEntityToOntology = async ({
  ontologyUri,
  termIdOrIri,
}: {
  ontologyUri: string;
  termIdOrIri: string;
}): Promise<{ success: boolean; status?: number; url?: string; body?: string; error?: string }> => {
  // Same-origin path whatever host the listing gave the spec URI under, so the proxy carries the
  // session to the backend.
  const specUrl = new URL(ontologyUri, API_CONFIG.BASE_URL).pathname;

  const memberIri = ontologyMemberIri(termIdOrIri);
  if (!memberIri) {
    return {
      success: false,
      url: specUrl,
      error: `"${termIdOrIri}" is neither an InterLex id nor an IRI, so it cannot be added as an ontology member.`,
    };
  }

  try {
    const resp = await fetch(specUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ add: [memberIri] }),
      redirect: 'manual',
    });
    const ok = resp.ok || resp.status === 0;
    if (!ok) {
      let body = '';
      try { body = await resp.text(); } catch { /* ignore */ }
      return { success: false, status: resp.status, url: specUrl, body };
    }
    return { success: true, status: resp.status, url: specUrl };
  } catch (error: any) {
    return { success: false, url: specUrl, error: error?.message || String(error) };
  }
};

export const createNewOntology = async ({
  groupname,
  ontologyName,
  title,
}: {
  groupname: string;
  ontologyName: string;
  title: string;
}) => {
  const endpoint = `/${groupname}/ontologies/uris/${ontologyName}/spec`;

  const data = {
    title: title,
  };

  const headers = {
    'Content-Type': 'application/json'
  };

  try {
    const postResponse = await fetch(endpoint, {
      method: 'POST',
      headers,
      credentials: "include",
      body: JSON.stringify(data),
      redirect: 'manual',
    });

    // Check for custom redirect header (all lowercase in fetch)
    const redirectLocation = postResponse.headers.get('x-redirect-location');

    // Base success on the POST response, not on the JSONLD fetch
    const isCreated = postResponse.ok || !!redirectLocation;

    if (redirectLocation) {
      const olympianRedirectLocation = redirectLocation.replace(API_CONFIG.INTERLEX_URL, API_CONFIG.BASE_URL).replace(/\.html$/, '.jsonld');

      // Try to fetch JSONLD for additional info, but don't let it determine success
      try {
        const getResponse = await fetch(olympianRedirectLocation);
        const jsonResponse = await getResponse.json();
        const newOntologyID = jsonResponse?.["@graph"]?.find((object: { [x: string]: string; }) => object["@type"] === "owl:Ontology")?.["@id"] || null;

        return {
          created: isCreated,
          location: olympianRedirectLocation,
          newOntologyID: newOntologyID,
          jsonldAvailable: true
        };
      } catch (jsonldError: any) {
        // JSONLD fetch failed, but ontology creation was successful
        console.warn('JSONLD fetch failed, but ontology was created successfully:', jsonldError);
        return {
          created: isCreated,
          location: olympianRedirectLocation,
          newOntologyID: null,
          jsonldAvailable: false,
          jsonldError: jsonldError?.message || String(jsonldError)
        };
      }
    }

    // Try to parse the response as JSON (if present)
    let jsonResponse: any = null;
    try {
      jsonResponse = await postResponse.json();
    } catch (e) {
      // No JSON body, ignore
    }

    return {
      created: isCreated,
      location: endpoint,
      jsonResponse,
      jsonldAvailable: false
    };
  } catch (error: any) {
    let errMsg = error?.message ?? String(error);
    return {
      created: false,
      error: errMsg,
    };
  }
};

export const getNewTokenApi = ({ groupname, data }: { groupname: string, data: any }) => {
  const endpoint = `/${groupname}${API_CONFIG.REAL_API.API_NEW_TOKEN}`;
  return createPostRequest<any, any>(endpoint, { "Content-Type": "application/json" })(data);
};

export const retrieveTokenApi = ({ groupname }: { groupname: string }) => {
  const endpoint = `/${groupname}${API_CONFIG.REAL_API.API_RETRIEVE_TOKEN}`;
  return createGetRequest<any, any>(endpoint, "application/json")();
};

export const forgotPassword = createPostRequest<any, ForgotPasswordReguest>(API_CONFIG.REAL_API.USER_RECOVER, { "Content-Type": "application/x-www-form-urlencoded" })

export const getMatchTerms = async (group: string, term: string, filters = {}) => {
  try {
    const response = await fetchTermDocument(group, term, BASE_EXTENSION);
    return termParser(response, term);
  } catch (err: any) {
    console.error(err.message);
    // If the request fails and we're not already trying 'base', try with 'base' as fallback
    if (group !== 'base') {
      try {
        const fallbackResponse = await fetchTermDocument('base', term, BASE_EXTENSION);
        return termParser(fallbackResponse, term);
      } catch (fallbackErr: any) {
        console.error('Fallback request also failed:', fallbackErr.message);
        return undefined;
      }
    }
    return undefined;
  }
};

export const getRawData = async (group: string, termID: string, format: string) => {
  try {
    return await fetchTermDocument(group, termID, format);
  } catch (err: any) {
    console.error(err.message);
    // If the request fails and we're not already trying 'base', try with 'base' as fallback
    if (group !== 'base') {
      try {
        return await fetchTermDocument('base', termID, format);
      } catch (fallbackErr: any) {
        console.error('Fallback request also failed:', fallbackErr.message);
        return undefined;
      }
    }
    return undefined;
  }
};

export const getVariants = async (group: string, term: string) => {
  return createGetRequest<any, any>(`/${group}/variants/${term}`, "application/json")();
};

export const getVersions = async (group: string, term: string) => {
  return requestTermPath(group, term, "/versions", "application/json");
};

// A single version snapshot of a term, identified by its identity-graph hash.
// Returns { prefixes, triples: [[subject, predicate, object], ...] }.
export const getTermVersion = async (group: string, term: string, identityGraph: string) => {
  return requestTermPath(group, term, `/versions/${identityGraph}`, "application/ld+json");
};

export const getTermDiscussions = async (group: string, variantID: string) => {
  return createGetRequest<any, any>(`/${group}/discussions/term/${variantID}`, "application/json")();
};

export const getVariant = (group: string, term: string) => {
  return createGetRequest<any, any>(`/${group}/variant/${term}`, "application/json")();
};

export const getTermPredicates = async ({
  groupname,
  termId,
  objToSub = true,
}: {
  groupname: string;
  termId: string;
  objToSub?: boolean;
}) => {
  const url = new URL(
    `/${groupname}/query/transitive/${encodeURIComponent(termId)}/ilx.partOf:?obj-to-sub=true`,
    window.location.origin
  ).toString();

  const resp = await fetch(url, {
    headers: { Accept: "application/ld+json" },
    credentials: "include",
  });
  if (!resp.ok) throw await buildRequestError(resp, url);
  const ct = resp.headers.get("content-type") || "";
  if (!/application\/(ld\+json|json)/i.test(ct)) {
    const err = new Error(`Server did not return JSON-LD (content-type: ${ct || "n/a"})`) as ApiRequestError;
    err.url = url;
    err.status = resp.status;
    err.body = `Expected JSON-LD but received content-type: ${ct || "n/a"}`;
    throw err;
  }
  const jsonld = await resp.json();

  // Build gold-standard predicate groups for the focus owl:Class
  const predicates = buildPredicateGroupsForFocus(jsonld, termId);
  return predicates;
};

export const getTermHierarchies = async ({
  groupname,
  termId,
  objToSub = false,
}: {
  groupname: string;
  termId: string;
  objToSub?: boolean;
}) => {
  const url = new URL(
    `/${groupname}/query/transitive/${encodeURIComponent(termId)}/ilx.partOf:?obj-to-sub=${objToSub}`,
    window.location.origin
  ).toString();

  const resp = await fetch(url, {
    headers: { Accept: "application/ld+json" },
    credentials: "include",
  });
  if (!resp.ok) throw await buildRequestError(resp, url);
  const ct = resp.headers.get("content-type") || "";
  if (!/application\/(ld\+json|json)/i.test(ct)) {
    const err = new Error(`Server did not return JSON-LD (content-type: ${ct || "n/a"})`) as ApiRequestError;
    err.url = url;
    err.status = resp.status;
    err.body = `Expected JSON-LD but received content-type: ${ct || "n/a"}`;
    throw err;
  }
  const jsonld = await resp.json();

  // Only what Hierarchy needs
  const parsed = jsonldToTriplesAndEdges(jsonld);
  const triples = Array.isArray(parsed) ? parsed : (parsed?.triples || parsed?.edges || []);

  return { triples };
};

export const checkPotentialMatches = async (group: string, data: any) => {
  return createPostRequest<any, any>(`/${group}${API_CONFIG.REAL_API.CHECK_ENTITY}`, { "Content-Type": "application/json" })(data);
};

export type PropertyRdfType = 'owl:ObjectProperty' | 'owl:AnnotationProperty';

export type CreatePropertyResult =
  | { iri: string }
  | { clashes: string[] }
  | { error: string };

// A new predicate is an ordinary entity typed as an OWL property. entity-new
// answers a clash with a bare 409, so entity-check runs first to name the
// existing IRIs instead. Domain, range, definition etc. are added later by
// editing the new term like any other.
export const createProperty = async (
  group: string,
  { rdfType, label, exact = [] }: { rdfType: PropertyRdfType; label: string; exact?: string[] }
): Promise<CreatePropertyResult> => {
  const data = { 'rdf-type': rdfType, label, exact };
  try {
    await checkPotentialMatches(group, data);
  } catch (error: any) {
    const existing = error?.response?.data?.existing;
    if (error?.response?.status === 409 && existing) return { clashes: Object.keys(existing) };
    return { error: error?.message || 'Could not check for existing predicates' };
  }

  const { termId, status } = await createNewEntity({ group, data });
  if (!termId) return { error: `Could not create the predicate (HTTP ${status})` };
  return { iri: `${API_CONFIG.INTERLEX_URL}/${group}/${termId}` };
};

/* ------------------------------------------------------------------ *
 * Pull requests (variant → curated merge proposals)
 * ------------------------------------------------------------------ */

export interface PullRequestResult {
  ok: boolean;
  status: number;
  /** URL of the created pull request, e.g. "http://host/base/pulls/3" */
  pullUrl?: string;
  /** Numeric id parsed out of pullUrl */
  pullId?: string;
  /** Human readable failure reason, set when ok === false */
  error?: string;
}

// The backend answers create with 303 + Location. Dev (vite) and prod (nginx) proxies both
// intercept it: the location arrives either as the X-Redirect-Location header or as a JSON
// body ({location} from the proxies, {redirect} when the backend answers Accept: json itself).
const readRedirectLocation = (resp: Response, raw: string): string => {
  const header = resp.headers.get('x-redirect-location');
  if (header) return header;
  try {
    const json = JSON.parse(raw);
    return json?.location || json?.redirect || '';
  } catch {
    return '';
  }
};

// Backend statuses documented for pull-new; anything else falls back to the response body.
const PULL_NEW_ERRORS: Record<number, string> = {
  401: 'You do not have permission to open a merge request from this fork.',
  409: 'There is nothing to merge: this variant does not differ from the curated term.',
  422: 'The merge request is missing required information or it is invalid.',
};

/**
 * Open a merge request proposing the changes made in `groupFrom`'s variant of `termId`
 * against the curated (`groupTo`, normally "base") version.
 *
 * POST /<group-from>/priv/pull-new — `group-from` must match the group in the path.
 */
export const createPullRequest = async ({
  groupFrom,
  groupTo = 'base',
  termId,
  perspectiveFrom,
  perspectiveTo,
}: {
  groupFrom: string;
  groupTo?: string;
  termId: string;
  perspectiveFrom?: string;
  perspectiveTo?: string;
}): Promise<PullRequestResult> => {
  const endpoint = `/${groupFrom}${API_CONFIG.REAL_API.PULL_NEW}`;
  const body: Record<string, string> = {
    subject: `${API_CONFIG.INTERLEX_URL}/${groupFrom}/${termId}`,
    'group-from': groupFrom,
    'group-to': groupTo,
  };
  // Optional; the backend defaults them to the group names.
  if (perspectiveFrom) body['perspective-name-from'] = perspectiveFrom;
  if (perspectiveTo) body['perspective-name-to'] = perspectiveTo;

  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'include',
      body: JSON.stringify(body),
    });

    let raw = '';
    try { raw = await resp.text(); } catch { /* body not readable */ }

    const location = readRedirectLocation(resp, raw);
    // 303 is the success path; the proxies rewrite it to 200 + JSON, so accept both.
    if (location) {
      return {
        ok: true,
        status: resp.status,
        pullUrl: location,
        pullId: location.match(/\/pulls\/(\d+)/)?.[1],
      };
    }

    if (resp.ok) return { ok: true, status: resp.status };

    return {
      ok: false,
      status: resp.status,
      error: PULL_NEW_ERRORS[resp.status] || raw || `Request failed with HTTP ${resp.status}.`,
    };
  } catch (error: any) {
    return { ok: false, status: 0, error: error?.message || String(error) };
  }
};

/**
 * Fetch one side of a merge request (`from-variant-uri` / `to-variant-uri`) and parse it into
 * the Term shape the delta panels render.
 *
 * The record carries absolute backend URIs; only the path is used so the request goes through
 * the app's own origin (and therefore the /versions proxy) instead of cross-origin.
 */
export const getVariantTerm = async (variantUri: string, termId?: string) => {
  if (!variantUri) return null;

  let path = variantUri;
  try {
    path = new URL(variantUri).pathname;
  } catch {
    /* already a path */
  }

  const jsonld = await createGetRequest<any, any>(path, "application/ld+json")();
  return versionToTerm(jsonld, termId);
};

/**
 * GET /<group>/priv/role — the signed-in user's role in `group`.
 * Used to decide whether the merge controls apply; returns null when there is no session or
 * the user holds no role there (both answer 401).
 */
export const getUserRoleForGroup = async (group: string) => {
  try {
    return await createGetRequest<any, any>(`/${group}${API_CONFIG.REAL_API.USER_ROLE}`, "application/json")();
  } catch (error: any) {
    if (error?.response?.status !== 401) console.warn(`getUserRoleForGroup(${group}) failed:`, error);
    return null;
  }
};

/** GET /<group>/pulls — every merge request that group is involved in. */
export const getPullRequests = async (group: string) => {
  return createGetRequest<any, any>(`/${group}${API_CONFIG.REAL_API.PULLS}`, "application/json")();
};

/** GET /<group>/pulls/<pullId> — a single merge request, with its status log. */
export const getPullRequest = async (group: string, pullId: string) => {
  return createGetRequest<any, any>(`/${group}${API_CONFIG.REAL_API.PULLS}/${pullId}`, "application/json")();
};

/**
 * Every merge request the backend holds, found by walking the id sequence.
 *
 * `/<group>/pulls` only lists requests *into* that group, so a user's own outgoing requests are
 * invisible from their group and nothing enumerates them — but a single record is readable from
 * any group path (the path group is not cross-checked) and ids are one global sequence, so
 * walking it is the only way to see the whole picture.
 *
 * Walks in batches and stops as soon as a whole batch comes back empty; `truncated` reports
 * hitting `maxId` first, so a caller can say so rather than quietly showing a partial list.
 */
export const listAllPullRequests = async ({
  group = 'base',
  maxId = 200,
  batchSize = 10,
}: { group?: string; maxId?: number; batchSize?: number } = {}): Promise<{ records: any[]; truncated: boolean }> => {
  const records: any[] = [];

  for (let start = 1; start <= maxId; start += batchSize) {
    const ids = Array.from(
      { length: Math.min(batchSize, maxId - start + 1) },
      (_, offset) => start + offset
    );
    const batch = await Promise.all(
      // A 404 is the end of the sequence (or a gap in it), not a failure.
      ids.map(id => getPullRequest(group, String(id)).catch(() => null))
    );
    const found = batch.filter(Boolean);
    records.push(...found);
    if (!found.length) return { records, truncated: false };
  }

  return { records, truncated: true };
};

/**
 * POST /<group>/pulls/<pullId>/ops/merge — accept a merge request.
 * `<group>` must be the *to* group, and the identities come straight off the GET.
 */
export const mergePullRequest = async ({
  group,
  pullId,
  expectedFromIdentity,
  expectedToIdentity,
}: {
  group: string;
  pullId: string;
  expectedFromIdentity: string;
  expectedToIdentity: string;
}): Promise<{ ok: boolean; status: number; error?: string }> => {
  const endpoint = `/${group}${API_CONFIG.REAL_API.PULLS}/${pullId}/ops/merge`;
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        'expected-from-identity': expectedFromIdentity,
        'expected-to-identity': expectedToIdentity,
      }),
    });
    if (resp.ok) return { ok: true, status: resp.status };
    let raw = '';
    try { raw = await resp.text(); } catch { /* body not readable */ }
    const messages: Record<number, string> = {
      401: 'You do not have permission to merge this request.',
      422: 'The merge request is missing the expected identities.',
    };
    return { ok: false, status: resp.status, error: messages[resp.status] || raw || `HTTP ${resp.status}` };
  } catch (error: any) {
    return { ok: false, status: 0, error: error?.message || String(error) };
  }
};
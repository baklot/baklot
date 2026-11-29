/**
 * What Firestore accepts as the path of one document: collection and document names in pairs, so an even number of non-empty segments, none of
 * them `.`, `..` or of the reserved form `__name__`, each at most 1500 bytes. `firestore.doc()` throws for anything else, and the deployed state
 * adapter and the memory store both call this first, so a path the memory store takes is a path Firestore takes.
 */
export function assertFirestoreDocumentPath(path: string): void {
  const segments = path.split("/");
  if (segments.length % 2 !== 0) throw new Error(`invalid Firestore document path ${JSON.stringify(path)}: ${segments.length} segments, a document path has an even number`);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || /^__.*__$/.test(segment) || new TextEncoder().encode(segment).length > 1500) {
      throw new Error(`invalid Firestore document path ${JSON.stringify(path)}: invalid segment ${JSON.stringify(segment)}`);
    }
  }
}

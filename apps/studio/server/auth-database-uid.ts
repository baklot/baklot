const DATABASE_UID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The Firestore database UID identifies the actual database, not its reusable project/name pair. */
export function validAuthDatabaseUid(uid: unknown): uid is string {
  return typeof uid === "string" && DATABASE_UID.test(uid);
}

/** Legacy artifacts remain usable only while the runtime itself has no database UID. */
export function authDatabaseUidMatches(current: string | undefined, recorded: unknown): boolean {
  if (current === undefined) return recorded === undefined;
  return validAuthDatabaseUid(current) && recorded === current;
}

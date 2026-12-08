const DATABASE_UID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const STUDIO_AUTH_ACTIVATION_PATH = "studioAdmission/activation";

/** Admission activation is one-way for a guarded serving database. */
export function validateAuthActivation(record: unknown, databaseUid: string | undefined): void {
  if (record === null) {
    if (databaseUid !== undefined) throw new Error("studio admission activation marker is missing");
    return;
  }
  if (typeof record !== "object" || Array.isArray(record) || Object.keys(record).length !== 2
    || Reflect.get(record, "format") !== "studio-admission-activation-v1"
    || !validAuthDatabaseUid(Reflect.get(record, "databaseUid"))) throw new Error("invalid studio admission activation marker");
  if (databaseUid === undefined || Reflect.get(record, "databaseUid") !== databaseUid) throw new Error("studio admission activation UID does not match");
}

/** The Firestore database UID identifies the actual database, not its reusable project/name pair. */
export function validAuthDatabaseUid(uid: unknown): uid is string {
  return typeof uid === "string" && DATABASE_UID.test(uid);
}

/** Legacy artifacts remain usable only while the runtime itself has no database UID. */
export function authDatabaseUidMatches(current: string | undefined, recorded: unknown): boolean {
  if (current === undefined) return recorded === undefined;
  return validAuthDatabaseUid(current) && recorded === current;
}

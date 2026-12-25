import { DatabaseSync } from "node:sqlite";

/**
 * Removes one optional Attachment family from every Run in a closed store, so a test can read
 * the store an earlier producer would have written before it recorded that family.
 * Closure digests are left alone, so only the project's own store can be read this way.
 */
export function omitAttachmentFamily(record: string, family: string): void {
  const db = new DatabaseSync(record);
  try {
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    const triggers = db
      .prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'")
      .all() as { readonly name: string; readonly sql: string }[];
    for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
    const removed = db.prepare("DELETE FROM ne19_attachments WHERE family=?").run(family);
    if (Number(removed.changes) === 0) throw new Error(`The store has no ${family} Attachment`);
    for (const { sql } of triggers) db.exec(sql);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

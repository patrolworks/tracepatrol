export class QueryError extends Error {
  override name = "QueryError";
}

/** Records the store refused for good while the rest of the batch was stored. */
export class Refused extends Error {
  override name = "Refused";
  constructor(readonly records: number) {
    super(`${records} record(s) refused by the store`);
  }
}

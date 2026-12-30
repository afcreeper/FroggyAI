/**
 * Render-side audit adapter. The authenticated Company state API owns the D1
 * binding; this callback never exposes credentials or database access to agents.
 */
export function createStateApiAuditWriter({ state } = {}) {
  if (!state || typeof state.appendAuditEvent !== "function") {
    throw new TypeError("A Company state client with canonical D1 audit support is required.");
  }
  const audit = async (event) => {
    const result = await state.appendAuditEvent(event);
    if (result?.stored !== true || typeof result.event_id !== "string" ||
        result.event_id !== event.eventId) {
      throw new Error("Canonical D1 audit append could not be confirmed.");
    }
    return { status: result.inserted ? "appended" : "duplicate", eventId: result.event_id };
  };
  Object.defineProperty(audit, "failClosed", { value: true });
  return audit;
}

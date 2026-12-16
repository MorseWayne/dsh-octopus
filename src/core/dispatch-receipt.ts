/** A locally authored preparation diagnostic, never arbitrary provider/approval text. */
export class PreparationRefused extends Error {
  constructor(reason?: string | { detail: string }, options?: ErrorOptions) {
    super(typeof reason === 'string' ? reason : reason?.detail, options);
  }
}

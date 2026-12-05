// Shell quoting for commands run in the Sandbox.

/** Single-quotes `value` for sh. */
export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

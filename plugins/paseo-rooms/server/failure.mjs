/** An error with a stable code. Messages and codes never contain links or credentials. */
export const failure = (code, message, details = {}) => Object.assign(new Error(`${code}: ${message}`), { code, ...details });

/** Only a short identifier reaches a log: never a message, URL, host or credential. */
export const codeOf = error => (/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error?.code ?? '') ? error.code : 'internal_error');

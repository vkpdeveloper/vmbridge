/** Everything VM Bridge installs or keeps lives here, on the disk that survives sleep. */
export const root = "/workspace/.vmbridge";

/** `value` as one word for any POSIX shell, whatever it holds. A shell word cannot hold a NUL byte. */
export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

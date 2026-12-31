/** A choice made here, shown from the moment it is picked until it is settled. */
export interface Choice<T> {
  value: T;
  saved: boolean;
  /** The live values it comes after: what there was when it was picked, and what was picked here just before it. */
  after: string[];
}

export const choose = <T>(value: T, before: Choice<T> | null, live: T): Choice<T> => ({
  value,
  saved: false,
  after: [...(before ? [...before.after, JSON.stringify(before.value)] : []), JSON.stringify(live)],
});

/** Whether the live value counts again: it has the saved choice, or something newer from elsewhere, such as another tab. */
export const isSettled = <T>({ value, saved, after }: Choice<T>, live: T) => {
  const now = JSON.stringify(live);
  return saved && (now === JSON.stringify(value) || !after.includes(now));
};

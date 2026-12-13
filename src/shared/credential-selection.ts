/** A tie keeps the earlier credential in configuration order. */
export function selectProviderCredential<
  T extends { priority: number; disabled: boolean },
>(provider: { credentials: readonly T[] }): T | undefined {
  let selected: T | undefined;
  for (const credential of provider.credentials) {
    if (
      !credential.disabled &&
      (!selected || credential.priority > selected.priority)
    )
      selected = credential;
  }
  return selected;
}

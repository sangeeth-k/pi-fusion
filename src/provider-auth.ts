export interface ProviderAuthRegistry {
  getProviderAuthStatus(provider: string): { configured: boolean };
  getProviderAuth(provider: string): Promise<unknown>;
}

export async function providerHasAuth(registry: ProviderAuthRegistry, provider: string): Promise<boolean> {
  try {
    if (!registry.getProviderAuthStatus(provider).configured) return false;
    return Boolean(await registry.getProviderAuth(provider));
  } catch {
    return false;
  }
}

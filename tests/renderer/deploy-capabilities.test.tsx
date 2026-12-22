import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useMultiProtocol } from '../../src/renderer/src/components/DeploymentForm';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('uses single-protocol controls with a desktop preload that predates capabilities', () => {
  vi.stubGlobal('api', { deploy: {} });
  const { result } = renderHook(useMultiProtocol);
  expect(result.current).toBe(false);
});

it('enables multi-protocol controls when the desktop reports support', async () => {
  vi.stubGlobal('api', { deploy: { capabilities: async () => ({ multiProtocol: true }) } });
  const { result } = renderHook(useMultiProtocol);
  await waitFor(() => expect(result.current).toBe(true));
});

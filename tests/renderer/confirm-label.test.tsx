import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ConfirmModal } from '../../src/renderer/src/components/ConfirmModal';
import { useApp } from '../../src/renderer/src/store/app';

afterEach(() => cleanup());

it('names the field where the confirmation word is typed, for screen readers', () => {
  void useApp.getState().confirm({ title: 'Log out?', body: 'x', tone: 'danger', confirmLabel: 'Log out', requireType: 'LOGOUT' });
  render(<ConfirmModal />);
  expect(screen.getByRole('textbox', { name: 'Type LOGOUT to confirm' })).toBeTruthy();
});

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../../src/app/App';

describe('App', () => {
  it('renders the File Drop home screen with Receive and Send actions', () => {
    render(<App />);
    expect(
      screen.getByRole('heading', { name: 'Move a file to a shared computer without signing in' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Receive' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Send' })).toBeInTheDocument();
  });
});

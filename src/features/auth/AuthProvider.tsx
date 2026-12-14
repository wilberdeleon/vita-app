import { createContext, useContext, type PropsWithChildren } from 'react';

export type AuthUser = {
  id: string;
  firstName: string;
  email: string;
};

export type AuthState = {
  status: 'loading' | 'signedOut' | 'signedIn';
  user: AuthUser | null;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
};

/**
 * A stand-in, and a release blocker: every user is greeted with this name.
 * Version 1.0 is proposed without accounts, so Phase 3 replaces this with an
 * optional name the user enters (docs/Release-Checklist.md).
 */
const MOCK_USER: AuthUser = {
  id: 'mock-user',
  firstName: 'Wilber',
  email: 'wilber@vita.app',
};

const AuthContext = createContext<AuthState>({
  status: 'signedIn',
  user: MOCK_USER,
  signIn: async () => {},
  signOut: async () => {},
});

export function AuthProvider({ children }: PropsWithChildren) {
  const value: AuthState = {
    status: 'signedIn',
    user: MOCK_USER,
    signIn: async () => {},
    signOut: async () => {},
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  return useContext(AuthContext);
}

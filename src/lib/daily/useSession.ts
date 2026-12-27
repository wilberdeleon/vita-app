import { useState } from 'react';
import { openSession, type Session } from './safeList';

/** The session this component was mounted in. It stays that one, however long something keeps a function it made. */
export function useSession(): Session {
  return useState(openSession)[0];
}

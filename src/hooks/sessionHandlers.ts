import type { ChatSession, ChatMessage, Character, AIProvider, Persona } from "../types/chat";
import { dbService } from "../services/database";
import { resolveGreeting } from "../lib/prompt";

export interface SessionHandlerParams {
  sessions: ChatSession[];
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>;
  setCurrentSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  selectedCharacter?: Character;
  persona?: Persona;
  selectedProvider: AIProvider;
  selectedModel: string;
  currentSessionId: string | null;
  messages: ChatMessage[];
  characters?: Character[];
  isSwitchingSessionRef: React.MutableRefObject<boolean>;
  sessionSignatureCache: React.MutableRefObject<Map<string, string>>;
}

export function getSessionParticipantIds(session: ChatSession | undefined | null): string[] {
  if (!session) return [];
  if (session.participantIds && session.participantIds.length > 0) return session.participantIds;
  return session.characterId ? [session.characterId] : [];
}

/** The character's opening line, with any alternates ready to swipe through. */
export function greetingMessage(character: Character, persona?: Persona): ChatMessage {
  const versions = [character.greeting, ...(character.alternateGreetings ?? [])]
    .filter((text): text is string => !!text?.trim())
    .map((text) => resolveGreeting(text, character, persona));
  return {
    id: crypto.randomUUID(),
    role: "assistant",
    content: versions[0],
    timestamp: new Date(),
    characterId: character.id,
    swipes: versions.length > 1 ? versions : undefined,
    swipeIndex: versions.length > 1 ? 0 : undefined,
  };
}

export const hasGreeting = (character: Character) =>
  !!character.greeting?.trim() || !!character.alternateGreetings?.some((text) => text.trim());

/**
 * Adds greeting messages for characters that have one and haven't spoken yet.
 * Used when starting a fresh chat with characters.
 */
async function seedGreetings(
  sessionId: string,
  participants: Character[],
  existingMessages: ChatMessage[],
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>,
  persona?: Persona
): Promise<void> {
  const greetings = participants
    .filter((c) => hasGreeting(c) && !existingMessages.some((m) => m.characterId === c.id))
    .map((c) => greetingMessage(c, persona));

  if (greetings.length === 0) return;

  try {
    await dbService.addMessages(sessionId, greetings);
  } catch (err) {
    console.error("Failed to persist greetings:", err);
  }
  setMessages((prev) => [...prev, ...greetings]);
}

export const createNewSession = async (
  params: Pick<SessionHandlerParams, 'selectedCharacter' | 'selectedProvider' | 'selectedModel'>,
  participantIds?: string[]
): Promise<ChatSession> => {
  // Prefer explicit participants; fall back to the selected character
  const ids = participantIds && participantIds.length > 0
    ? participantIds
    : params.selectedCharacter
      ? [params.selectedCharacter.id]
      : [];

  const newSession: ChatSession = {
    id: crypto.randomUUID(),
    title: "New Conversation",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages: [],
    characterId: ids[0],
    participantIds: ids.length > 0 ? ids : undefined,
    provider: params.selectedProvider || undefined,
    selectedModel: params.selectedModel || '',
  };
  await dbService.createSession(newSession);
  return newSession;
};

/** A chat nobody has written in yet: at most each participant's opening line. */
export function isUntouched(messages: ChatMessage[], participantIds: string[]): boolean {
  if (messages.some((m) => m.role !== "assistant")) return false;
  const speakers = new Set<string>();
  for (const m of messages) {
    if (!m.characterId || !participantIds.includes(m.characterId) || speakers.has(m.characterId)) return false;
    speakers.add(m.characterId);
  }
  return true;
}

export const clearChatHandler = async (params: SessionHandlerParams, participantsToCarry?: string[]) => {
  const {
    sessions,
    currentSessionId,
    setSessions,
    setCurrentSessionId,
    setMessages,
    setError
  } = params;

  // Carry the current cast of characters into the fresh chat by default
  const previousSession = sessions.find((s) => s.id === currentSessionId);
  const carriedParticipants =
    participantsToCarry ??
    (previousSession ? getSessionParticipantIds(previousSession) : []);
  
  // Reuse an untouched chat with the same cast instead of piling up empty ones
  const sameCast = (session: ChatSession) => {
    const ids = getSessionParticipantIds(session);
    return ids.length === carriedParticipants.length && ids.every((id) => carriedParticipants.includes(id));
  };
  if (previousSession && sameCast(previousSession) && isUntouched(params.messages, carriedParticipants)) {
    setError(null);
    return;
  }
  for (const candidate of sessions) {
    if (candidate.id === currentSessionId || !sameCast(candidate)) continue;
    if (!isUntouched(candidate.messages, carriedParticipants)) continue;
    // The in-memory copy can lag behind, so confirm with the database before switching
    const fresh = await dbService.getSession(candidate.id).catch(() => null);
    if (!fresh || !isUntouched(fresh.messages, carriedParticipants)) continue;
    setSessions((prev) => prev.map((s) => (s.id === fresh.id ? fresh : s)));
    setCurrentSessionId(fresh.id);
    setMessages(fresh.messages);
    setError(null);
    return;
  }

  const newSession = await createNewSession(params, carriedParticipants);
  setSessions((prev) => [newSession, ...prev]);
  setCurrentSessionId(newSession.id);
  setMessages([]);
  setError(null);

  // Kick off chats with each participant's opening line
  if (params.characters) {
    const greeters = params.characters.filter((c) =>
      carriedParticipants.includes(c.id)
    );
    if (greeters.length > 0) {
      await seedGreetings(newSession.id, greeters, [], params.setMessages, params.persona);
    }
  }
};

export const loadSessionHandler = async (
  sessionId: string,
  params: SessionHandlerParams & {
    setActiveTargetId?: React.Dispatch<React.SetStateAction<string | null>>;
    connectionExists: (id: AIProvider) => boolean;
  },
  characters: Character[],
  setSelectedProvider: React.Dispatch<React.SetStateAction<AIProvider>>,
  setSelectedModel: React.Dispatch<React.SetStateAction<string>>,
  setSelectedCharacter: React.Dispatch<React.SetStateAction<Character | undefined>>,
  startTransition: (callback: () => void) => void
) => {
  const {
    isSwitchingSessionRef,
    setCurrentSessionId,
    sessions,
    setMessages
  } = params;

  isSwitchingSessionRef.current = true;

  // First check if session is already in memory (sessions array)
  let session = sessions.find((s) => s.id === sessionId);
  
  // Only fetch from DB if not found in memory or if messages might be stale
  if (!session || session.messages.length === 0) {
    console.log('Fetching session from DB:', sessionId);
    const dbSession = await dbService.getSession(sessionId);
    if (dbSession) {
      session = dbSession;
      // Update the in-memory sessions array with fresh data
      params.setSessions(prevSessions => 
        prevSessions.map(s => s.id === sessionId ? dbSession : s)
      );
    }
  }
  
  if (session) {
    // Batch all state updates to minimize re-renders
    startTransition(() => {
      // Update current session immediately
      setCurrentSessionId(sessionId);
      
      // Restore provider and model (high priority)
      // A session can outlive its connection, so keep the current one in that case
      if (session.provider && params.connectionExists(session.provider)) {
        setSelectedProvider(session.provider);
        if (session.selectedModel) {
          setSelectedModel(session.selectedModel);
        }
      }
      
      // Update messages and character together
      setMessages(session.messages);
      
      // Restore the active speaking target: last character who replied,
      // falling back to the first participant.
      const participantIds = getSessionParticipantIds(session);
      const lastAssistantChar = [...session.messages]
        .reverse()
        .find((m) => m.role === 'assistant' && m.characterId)?.characterId;
      
      const activeTargetId = lastAssistantChar ?? participantIds[0] ?? null;
      params.setActiveTargetId?.(activeTargetId);

      const primaryId = session.characterId ?? activeTargetId ?? undefined;
      const foundChar = primaryId ? characters.find((c) => c.id === primaryId) : undefined;
      setSelectedCharacter(foundChar);
    });
  } else {
    // Session not found, just update the current session ID
    setCurrentSessionId(sessionId);
  }
  
  // Re-enable autosave after this turn of the event loop
  setTimeout(() => {
    isSwitchingSessionRef.current = false;
  }, 0);
};

export const renameSessionHandler = async (
  sessionId: string,
  newTitle: string,
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>
) => {
  try {
    await dbService.updateSession(sessionId, {
      title: newTitle.trim() || "Untitled",
    });
    setSessions((prev) =>
      prev.map((session) =>
        session.id === sessionId
          ? { ...session, title: newTitle.trim() || "Untitled" }
          : session
      )
    );
  } catch (error) {
    console.error("Failed to rename session in database:", error);
    // Update local state anyway
    setSessions((prev) =>
      prev.map((session) =>
        session.id === sessionId
          ? { ...session, title: newTitle.trim() || "Untitled" }
          : session
      )
    );
  }
};

export const deleteSessionHandler = async (
  sessionId: string,
  params: SessionHandlerParams
) => {
  const { setSessions, sessionSignatureCache } = params;
  
  try {
    await dbService.deleteSession(sessionId);
    setSessions((prev) =>
      prev.filter((session) => session.id !== sessionId)
    );
    // Remove from signature cache
    sessionSignatureCache.current.delete(sessionId);
  } catch (error) {
    console.error("Failed to delete session from database:", error);
    // Update local state anyway
    setSessions((prev) =>
      prev.filter((session) => session.id !== sessionId)
    );
    // Remove from signature cache
    sessionSignatureCache.current.delete(sessionId);
  }
};

export const duplicateSessionHandler = async (
  sessionId: string,
  sessions: ChatSession[],
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>
) => {
  try {
    const newSessionId = crypto.randomUUID();
    const newTitle =
      sessions.find((s) => s.id === sessionId)?.title + " (Copy)" || "Copy";

    const newSession = await dbService.duplicateSession(
      sessionId,
      newSessionId,
      newTitle
    );
    if (newSession) {
      setSessions((prev) => [newSession, ...prev]);
    }
  } catch (error) {
    console.error("Failed to duplicate session in database:", error);
    // Fallback to local duplication
    const session = sessions.find((s) => s.id === sessionId);
    if (session) {
      const newSession: ChatSession = {
        ...session,
        id: crypto.randomUUID(),
        title: `${session.title} (Copy)`,
        createdAt: new Date().toISOString(),
      };
      setSessions((prev) => [newSession, ...prev]);
    }
  }
};

export const saveCurrentAsSessionHandler = async (
  currentSessionId: string | null,
  selectedCharacter: Character | undefined,
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>,
  title?: string
) => {
  if (!currentSessionId) return null;
  
  await dbService.updateSession(currentSessionId, {
    title: title || "Saved Conversation",
    characterId: selectedCharacter?.id,
    updatedAt: new Date().toISOString(),
  });
  
  setSessions((prev) =>
    prev.map((s) =>
      s.id === currentSessionId
        ? {
            ...s,
            title: title || "Saved Conversation",
            characterId: selectedCharacter?.id,
            updatedAt: new Date().toISOString(),
          }
        : s
    )
  );
  
  return currentSessionId;
};

export const getSessionsByDateGroup = (sessions: ChatSession[]) => {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
  const thisWeek = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
  const thisMonth = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);

  const groups = {
    today: [] as ChatSession[],
    yesterday: [] as ChatSession[],
    thisWeek: [] as ChatSession[],
    thisMonth: [] as ChatSession[],
    older: [] as ChatSession[],
  };

  sessions.forEach((session) => {
    const sessionDate = new Date(session.updatedAt || session.createdAt);
    const sessionDay = new Date(
      sessionDate.getFullYear(),
      sessionDate.getMonth(),
      sessionDate.getDate()
    );

    if (sessionDay.getTime() === today.getTime()) {
      groups.today.push(session);
    } else if (sessionDay.getTime() === yesterday.getTime()) {
      groups.yesterday.push(session);
    } else if (sessionDate >= thisWeek) {
      groups.thisWeek.push(session);
    } else if (sessionDate >= thisMonth) {
      groups.thisMonth.push(session);
    } else {
      groups.older.push(session);
    }
  });

  // Sort each group by last updated (updatedAt or createdAt)
  Object.values(groups).forEach((group) => {
    group.sort(
      (a, b) =>
        new Date(b.updatedAt || b.createdAt).getTime() -
        new Date(a.updatedAt || a.createdAt).getTime()
    );
  });

  return groups;
};

export const sortedSessionsHandler = (
  sessions: ChatSession[],
  sortBy: "date" | "name" | "length" = "date"
) => {
  const sorted = [...sessions];
  switch (sortBy) {
    case "date":
      return sorted.sort(
        (a, b) =>
          new Date(b.updatedAt || b.createdAt).getTime() -
          new Date(a.updatedAt || a.createdAt).getTime()
      );
    case "name":
      return sorted.sort((a, b) => a.title.localeCompare(b.title));
    case "length":
      return sorted.sort((a, b) => b.messages.length - a.messages.length);
    default:
      return sorted;
  }
};

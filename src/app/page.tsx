"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isEmojiOnly, splitSpeechText, stripEmojis } from "./speech-utils";

type Panel = "voice" | "words" | "users" | "translate";

type ChatMessage = {
  id: number;
  user: string;
  text: string;
  color: string;
  time: string;
  badge?: string;
  speechStatus?: "pending" | "reading" | "read" | "failed" | "skipped";
};

type SpeechQueueItem = {
  messageId: number;
  text: string;
  rate: number;
  pitch: number;
  volume: number;
  voiceURI: string;
};

type TemporaryMute = {
  user: string;
  expiresAt: number;
};

type OutageRecord = {
  channel: string;
  disconnectedAt: number;
  reconnectedAt: number;
  durationMs: number;
};

type MuteDuration = "hour" | "day" | "permanent";
type Theme = "dark" | "light";

const fallbackVoices = [
  { name: "Voz padrão do navegador", lang: "pt-BR", voiceURI: "" },
];

const azureVoices = [
  { name: "Microsoft Antônio Neural — Português (Brasil)", lang: "pt-BR", voiceURI: "azure:pt-BR-AntonioNeural" },
  { name: "Microsoft Francisca Neural — Português (Brasil)", lang: "pt-BR", voiceURI: "azure:pt-BR-FranciscaNeural" },
];

async function speakChunk(text: string, rate: number, pitch: number, volume: number, voiceURI = ""): Promise<void> {
  if (voiceURI.startsWith("azure:")) {
    const response = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice: voiceURI.slice(6), rate, pitch }),
    });
    if (!response.ok) throw new Error("Não foi possível gerar o áudio Azure.");
    const objectUrl = URL.createObjectURL(await response.blob());
    const audio = new Audio(objectUrl);
    audio.volume = volume;
    try {
      await new Promise<void>((resolve, reject) => {
        audio.onended = () => resolve();
        audio.onerror = () => reject(new Error("Não foi possível reproduzir o áudio."));
        void audio.play().catch(reject);
      });
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
    return;
  }
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  await new Promise<void>((resolve, reject) => {
    const utterance = new SpeechSynthesisUtterance(text);
    const selectedVoice = window.speechSynthesis.getVoices().find((voice) => voice.voiceURI === voiceURI);
    if (selectedVoice) {
      utterance.voice = selectedVoice;
      utterance.lang = selectedVoice.lang;
    } else {
      utterance.lang = "pt-BR";
    }
    utterance.rate = rate;
    utterance.pitch = pitch;
    utterance.volume = volume;
    utterance.onend = () => resolve();
    utterance.onerror = (event) => reject(new Error(`Falha na síntese: ${event.error}`));
    window.speechSynthesis.speak(utterance);
  });
}

async function speak(text: string, rate: number, pitch: number, volume: number, voiceURI = ""): Promise<void> {
  for (const chunk of splitSpeechText(text)) {
    await speakChunk(chunk, rate, pitch, volume, voiceURI);
  }
}

function sanitizeForSpeech(text: string, removeEmojis: boolean): string | null {
  const withoutUrls = text.replace(/(?:https?:\/\/|www\.)\S+/gi, " ");
  const cleanedText = (removeEmojis ? stripEmojis(withoutUrls) : withoutUrls)
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanedText || /^(?:https?:\/\/|www\.)/i.test(cleanedText)) return null;

  const compact = cleanedText.replace(/[\s\W_]+/gu, "").toLowerCase();
  if (compact.length >= 8) {
    if (/(.)\1{4,}/u.test(compact)) return null;
    if (/(.{1,3})\1{3,}/u.test(compact)) return null;
    if (/^(?:k|h|a|e|o|r|ç|rs|kk|ha|ah|rsrs|rç){4,}$/u.test(compact)) return null;
  }
  return cleanedText;
}

function formatElapsed(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

export default function Home() {
  const [channel, setChannel] = useState("");
  const [activeChannel, setActiveChannel] = useState("");
  const [connected, setConnected] = useState(false);
  const [connectionVersion, setConnectionVersion] = useState(0);
  const [connectionState, setConnectionState] = useState<"disconnected" | "connecting" | "connected" | "reconnecting" | "error">("disconnected");
  const [connectionError, setConnectionError] = useState("");
  const [connectionWarning, setConnectionWarning] = useState("");
  const [theme, setTheme] = useState<Theme>("dark");
  const [panel, setPanel] = useState<Panel>("voice");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [availableVoices, setAvailableVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voice, setVoice] = useState("");
  const [template, setTemplate] = useState("{msg}");
  const [rate, setRate] = useState(1.1);
  const [pitch, setPitch] = useState(1);
  const [volume, setVolume] = useState(0.9);
  const [autoScroll, setAutoScroll] = useState(true);
  const [ignoreBots, setIgnoreBots] = useState(true);
  const [ignoreCommands, setIgnoreCommands] = useState(true);
  const [maxQueue, setMaxQueue] = useState(20);
  const [muted, setMuted] = useState(false);
  const [blockedWords, setBlockedWords] = useState("spoiler\npolítica");
  const [blockedUsers, setBlockedUsers] = useState("nightbot\nstreamlabs");
  const [temporaryMutedUsers, setTemporaryMutedUsers] = useState<TemporaryMute[]>([]);
  const [muteDuration, setMuteDuration] = useState<MuteDuration>("hour");
  const [removeEmojis, setRemoveEmojis] = useState(true);
  const [ignoreLinks, setIgnoreLinks] = useState(false);
  const [ignoreRepeated, setIgnoreRepeated] = useState(false);
  const [ignoreEmojiOnly, setIgnoreEmojiOnly] = useState(true);
  const [duplicateWindow, setDuplicateWindow] = useState(8);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [queueCount, setQueueCount] = useState(0);
  const [queueEtaSeconds, setQueueEtaSeconds] = useState(0);
  const [failedCount, setFailedCount] = useState(0);
  const [queuePaused, setQueuePaused] = useState(false);
  const [speechError, setSpeechError] = useState("");
  const [connectionLostAt, setConnectionLostAt] = useState<number | null>(null);
  const [connectionClock, setConnectionClock] = useState(0);
  const [outageLog, setOutageLog] = useState<OutageRecord[]>([]);
  const [settingsFeedback, setSettingsFeedback] = useState("");
  const [translated, setTranslated] = useState(false);
  const settingsRef = useRef({ muted, ignoreBots, ignoreCommands, maxQueue, blockedWords, blockedUsers, temporaryMutedUsers, removeEmojis, ignoreLinks, ignoreRepeated, ignoreEmojiOnly, duplicateWindow, template, rate, pitch, volume, voice });
  const speechQueueRef = useRef<SpeechQueueItem[]>([]);
  const failedQueueRef = useRef<SpeechQueueItem[]>([]);
  const activeSpeechRef = useRef<SpeechQueueItem | null>(null);
  const recentMessagesRef = useRef<Map<string, number>>(new Map());
  const outageHistoryRef = useRef<OutageRecord[]>([]);
  const processSpeechQueueRef = useRef<() => void>(() => undefined);
  const settingsFileRef = useRef<HTMLInputElement>(null);
  const speakingRef = useRef(false);
  const queuePausedRef = useRef(false);
  const everConnectedRef = useRef(false);
  const disconnectStartedAtRef = useRef<number | null>(null);

  useEffect(() => {
    settingsRef.current = { muted, ignoreBots, ignoreCommands, maxQueue, blockedWords, blockedUsers, temporaryMutedUsers, removeEmojis, ignoreLinks, ignoreRepeated, ignoreEmojiOnly, duplicateWindow, template, rate, pitch, volume, voice };
  }, [blockedUsers, blockedWords, duplicateWindow, ignoreBots, ignoreCommands, ignoreEmojiOnly, ignoreLinks, ignoreRepeated, maxQueue, muted, pitch, rate, removeEmojis, temporaryMutedUsers, template, voice, volume]);

  useEffect(() => {
    window.queueMicrotask(() => {
      try {
        const saved = window.localStorage.getItem("twitchvoice-settings");
        if (saved) {
          const stored = JSON.parse(saved) as Record<string, unknown>;
          if (stored.theme === "dark" || stored.theme === "light") setTheme(stored.theme);
          if (typeof stored.muted === "boolean") setMuted(stored.muted);
          if (typeof stored.ignoreBots === "boolean") setIgnoreBots(stored.ignoreBots);
          if (typeof stored.maxQueue === "number") setMaxQueue(Math.max(1, Math.min(99, stored.maxQueue)));
          if (typeof stored.template === "string") setTemplate(stored.template);
          if (typeof stored.rate === "number") setRate(stored.rate);
          if (typeof stored.pitch === "number") setPitch(stored.pitch);
          if (typeof stored.volume === "number") setVolume(stored.volume);
          if (typeof stored.voiceURI === "string") setVoice(stored.voiceURI);
          if (typeof stored.blockedWords === "string") setBlockedWords(stored.blockedWords);
          if (typeof stored.blockedUsers === "string") setBlockedUsers(stored.blockedUsers);
          if (typeof stored.ignoreCommands === "boolean") setIgnoreCommands(stored.ignoreCommands);
          if (typeof stored.removeEmojis === "boolean") setRemoveEmojis(stored.removeEmojis);
          if (typeof stored.ignoreLinks === "boolean") setIgnoreLinks(stored.ignoreLinks);
          if (typeof stored.ignoreRepeated === "boolean") setIgnoreRepeated(stored.ignoreRepeated);
          if (typeof stored.ignoreEmojiOnly === "boolean") setIgnoreEmojiOnly(stored.ignoreEmojiOnly);
          if (typeof stored.duplicateWindow === "number") setDuplicateWindow(Math.max(1, Math.min(120, stored.duplicateWindow)));
          if (stored.muteDuration === "hour" || stored.muteDuration === "day" || stored.muteDuration === "permanent") {
            setMuteDuration(stored.muteDuration);
          }
          if (Array.isArray(stored.temporaryMutedUsers)) {
            setTemporaryMutedUsers(stored.temporaryMutedUsers.filter((item): item is TemporaryMute =>
              item !== null
              && typeof item === "object"
              && typeof item.user === "string"
              && typeof item.expiresAt === "number"
              && item.expiresAt > Date.now()
            ));
          }
          if (typeof stored.queuePaused === "boolean") {
            queuePausedRef.current = stored.queuePaused;
            setQueuePaused(stored.queuePaused);
          }
        }
      } catch {
        setSpeechError("Não foi possível carregar as configurações salvas.");
      } finally {
        setSettingsLoaded(true);
      }
    });
  }, []);

  useEffect(() => {
    if (connectionLostAt === null) return;
    const timer = window.setInterval(() => setConnectionClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [connectionLostAt]);

  useEffect(() => {
    if (temporaryMutedUsers.length === 0) return;
    const timer = window.setInterval(() => {
      setTemporaryMutedUsers((current) => current.filter((item) => item.expiresAt > Date.now()));
    }, 15000);
    return () => window.clearInterval(timer);
  }, [temporaryMutedUsers.length]);

  useEffect(() => {
    window.queueMicrotask(() => {
      try {
        const stored = JSON.parse(window.localStorage.getItem("twitchvoice-outages") || "[]");
        if (Array.isArray(stored)) {
          const history = stored.filter((item): item is OutageRecord =>
            item !== null
            && typeof item === "object"
            && typeof item.channel === "string"
            && typeof item.disconnectedAt === "number"
            && typeof item.reconnectedAt === "number"
            && typeof item.durationMs === "number"
          ).slice(-20);
          outageHistoryRef.current = history;
          setOutageLog(history);
        }
      } catch {
        setSettingsFeedback("Não foi possível carregar o histórico de quedas.");
      }
    });
  }, []);

  useEffect(() => {
    if (!settingsLoaded) return;
    const selectedVoice = availableVoices.find((item) => item.voiceURI === voice);
    window.localStorage.setItem("twitchvoice-settings", JSON.stringify({
      muted,
      theme,
      ignoreBots,
      maxQueue,
      template,
      rate,
      pitch,
      volume,
      voiceURI: voice,
      voiceName: selectedVoice?.name || "",
      voiceLang: selectedVoice?.lang || "pt-BR",
      blockedWords,
      blockedUsers,
      temporaryMutedUsers,
      muteDuration,
      ignoreCommands,
      removeEmojis,
      ignoreLinks,
      ignoreRepeated,
      ignoreEmojiOnly,
      duplicateWindow,
      autoScroll,
      queuePaused,
    }));
  }, [availableVoices, autoScroll, blockedUsers, blockedWords, duplicateWindow, ignoreBots, ignoreCommands, ignoreEmojiOnly, ignoreLinks, ignoreRepeated, maxQueue, muteDuration, muted, pitch, queuePaused, rate, removeEmojis, settingsLoaded, temporaryMutedUsers, template, theme, voice, volume]);

  const refreshQueueMetrics = useCallback(() => {
    const queued = [
      ...(activeSpeechRef.current ? [activeSpeechRef.current] : []),
      ...speechQueueRef.current,
    ];
    setQueueCount(queued.length);
    setQueueEtaSeconds(Math.ceil(queued.reduce(
      (total, item) => total + item.text.length / (14 * item.rate),
      0
    )));
  }, []);

  const processSpeechQueue = useCallback(() => {
    if (queuePausedRef.current || speakingRef.current || speechQueueRef.current.length === 0) return;
    const next = speechQueueRef.current.shift();
    if (!next) return;
    activeSpeechRef.current = next;
    speakingRef.current = true;
    refreshQueueMetrics();
    setMessages((current) => current.map((message) =>
      message.id === next.messageId ? { ...message, speechStatus: "reading" } : message
    ));
    void speak(next.text, next.rate, next.pitch, next.volume, next.voiceURI).then(() => {
      setSpeechError("");
      setMessages((current) => current.map((message) =>
        message.id === next.messageId ? { ...message, speechStatus: "read" } : message
      ));
    }).catch(() => {
      setSpeechError("Uma mensagem não pôde ser narrada; a fila continuará com as próximas.");
      failedQueueRef.current.push(next);
      setFailedCount((count) => count + 1);
      setMessages((current) => current.map((message) =>
        message.id === next.messageId ? { ...message, speechStatus: "failed" } : message
      ));
    }).finally(() => {
      speakingRef.current = false;
      activeSpeechRef.current = null;
      refreshQueueMetrics();
      processSpeechQueueRef.current();
    });
  }, [refreshQueueMetrics]);

  useEffect(() => {
    processSpeechQueueRef.current = processSpeechQueue;
  }, [processSpeechQueue]);

  useEffect(() => {
    if (!("speechSynthesis" in window)) return;
    const loadVoices = () => {
      const voices = window.speechSynthesis.getVoices()
        .filter((item) => item.lang.toLowerCase().startsWith("pt"))
        .sort((a, b) => Number(!/natural|neural|online|microsoft|google/i.test(b.name)) - Number(!/natural|neural|online|microsoft|google/i.test(a.name)));
      setAvailableVoices(voices);
      setVoice((current) => current || voices[0]?.voiceURI || "");
    };
    loadVoices();
    window.speechSynthesis.addEventListener("voiceschanged", loadVoices);
    return () => window.speechSynthesis.removeEventListener("voiceschanged", loadVoices);
  }, []);

  const statusText = connectionState === "connected"
    ? `Conectado · ${activeChannel}`
    : connectionState === "connecting"
      ? `Conectando · ${activeChannel}`
      : connectionState === "reconnecting"
        ? `Reconectando · ${activeChannel}`
      : connectionState === "error"
        ? "Erro na conexão"
        : "Desconectado";

  const visibleMessages = useMemo(() => messages.filter((message) => {
    const words = blockedWords.toLowerCase().split("\n").filter(Boolean);
    const users = blockedUsers.toLowerCase().split("\n").filter(Boolean);
    const temporaryMute = temporaryMutedUsers.some((item) =>
      item.user === message.user.toLowerCase() && item.expiresAt > Date.now()
    );
    return !users.includes(message.user.toLowerCase())
      && !temporaryMute
      && !words.some((word) => message.text.toLowerCase().includes(word));
  }), [messages, blockedWords, blockedUsers, temporaryMutedUsers]);

  const mutedUserNames = [
    ...blockedUsers.split("\n").map((user) => user.trim()).filter(Boolean),
    ...temporaryMutedUsers.map((item) => item.user),
  ].filter((user, index, users) => users.indexOf(user) === index);

  function toggleQueuePause() {
    const paused = !queuePausedRef.current;
    queuePausedRef.current = paused;
    setQueuePaused(paused);
    if (!paused) processSpeechQueueRef.current();
  }

  function removeQueuedMessage(messageId: number) {
    const remaining = speechQueueRef.current.filter((item) => item.messageId !== messageId);
    if (remaining.length === speechQueueRef.current.length) return;
    speechQueueRef.current = remaining;
    setMessages((current) => current.map((message) =>
      message.id === messageId ? { ...message, speechStatus: "skipped" } : message
    ));
    refreshQueueMetrics();
  }

  function retryFailedMessages() {
    const failed = failedQueueRef.current.splice(0);
    if (failed.length === 0) return;
    speechQueueRef.current.push(...failed);
    setFailedCount(0);
    refreshQueueMetrics();
    setMessages((current) => current.map((message) =>
      failed.some((item) => item.messageId === message.id)
        ? { ...message, speechStatus: "pending" }
        : message
    ));
    setSpeechError("");
    processSpeechQueueRef.current();
  }

  function toggleQuickMute(user: string) {
    const normalized = user.trim().toLowerCase();
    const permanentUsers = blockedUsers.split("\n").map((item) => item.trim().toLowerCase());
    if (permanentUsers.includes(normalized)) {
      setBlockedUsers((current) => current.split("\n").filter((item) => item.trim().toLowerCase() !== normalized).join("\n"));
      return;
    }

    const existingMute = temporaryMutedUsers.find((item) => item.user === normalized && item.expiresAt > Date.now());
    if (existingMute) {
      setTemporaryMutedUsers((current) => current.filter((item) => item.user !== normalized));
      return;
    }

    if (muteDuration === "permanent") {
      setBlockedUsers((current) => [...current.split("\n").map((item) => item.trim()).filter(Boolean), normalized].join("\n"));
      return;
    }

    const durationMs = muteDuration === "hour" ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    setTemporaryMutedUsers((current) => [
      ...current.filter((item) => item.user !== normalized),
      { user: normalized, expiresAt: Date.now() + durationMs },
    ]);
  }

  function unmuteUser(user: string) {
    const normalized = user.trim().toLowerCase();
    setBlockedUsers((current) => current.split("\n")
      .filter((item) => item.trim().toLowerCase() !== normalized)
      .join("\n"));
    setTemporaryMutedUsers((current) => current.filter((item) => item.user !== normalized));
  }

  const recordOutage = useCallback((channelName: string, disconnectedAt: number, reconnectedAt: number) => {
    const record = {
      channel: channelName,
      disconnectedAt,
      reconnectedAt,
      durationMs: reconnectedAt - disconnectedAt,
    };
    const next = [...outageHistoryRef.current, record].slice(-20);
    outageHistoryRef.current = next;
    setOutageLog(next);
    try {
      window.localStorage.setItem("twitchvoice-outages", JSON.stringify(next));
    } catch {
      setSettingsFeedback("Não foi possível salvar o histórico de quedas.");
    }
  }, []);

  useEffect(() => {
    if (!connected || !activeChannel) return;

    let active = true;
    let currentSocket: WebSocket | null = null;
    let retryTimer: number | null = null;
    let reconnectAttempt = 0;

    function scheduleReconnect() {
      if (!active) return;
      if (everConnectedRef.current) {
        if (disconnectStartedAtRef.current === null) {
          disconnectStartedAtRef.current = Date.now();
          setConnectionLostAt(disconnectStartedAtRef.current);
        }
        setConnectionWarning("A conexão caiu. Mensagens enviadas durante a interrupção podem ter sido perdidas; o Twitch não fornece histórico retroativo desse período.");
      }
      reconnectAttempt += 1;
      setConnectionState("reconnecting");
      const delay = Math.min(30000, 1000 * 2 ** Math.min(reconnectAttempt - 1, 5));
      retryTimer = window.setTimeout(connectSocket, delay);
    }

    function connectSocket() {
      if (!active) return;
      setConnectionState(reconnectAttempt ? "reconnecting" : "connecting");

      try {
        const socket = new WebSocket("wss://irc-ws.chat.twitch.tv:443");
        currentSocket = socket;
        socket.addEventListener("open", () => {
          if (!active || currentSocket !== socket) return;
          reconnectAttempt = 0;
          if (disconnectStartedAtRef.current !== null) {
            const disconnectedAt = disconnectStartedAtRef.current;
            const reconnectedAt = Date.now();
            const duration = reconnectedAt - disconnectedAt;
            recordOutage(activeChannel, disconnectedAt, reconnectedAt);
            setConnectionWarning(`Reconectado após ${formatElapsed(duration)}. Mensagens enviadas durante a interrupção podem ter sido perdidas; o Twitch não fornece histórico retroativo desse período.`);
            disconnectStartedAtRef.current = null;
            setConnectionLostAt(null);
          }
          everConnectedRef.current = true;
          socket.send("CAP REQ :twitch.tv/tags twitch.tv/commands twitch.tv/membership\r\n");
          socket.send("PASS SCHMOOPIIE\r\n");
          socket.send("NICK justinfan" + Math.floor(Math.random() * 900000 + 100000) + "\r\n");
          socket.send(`JOIN #${activeChannel}\r\n`);
          setConnectionError("");
          setConnectionState("connected");
        });

        socket.addEventListener("message", (event) => {
      if (!active || currentSocket !== socket) return;
      const raw = String(event.data);
      raw.split("\r\n").filter(Boolean).forEach((line) => {
        if (line.startsWith("PING")) {
          socket.send("PONG :tmi.twitch.tv\r\n");
          return;
        }
        if (!line.includes(" PRIVMSG #")) return;

        const messageMatch = line.match(/ PRIVMSG #[^ ]+ :(.*)$/);
        const userMatch = line.match(/display-name=([^;]*)/);
        const colorMatch = line.match(/color=([^;]*)/);
        const badgesMatch = line.match(/badges=([^;]*)/);
        if (!messageMatch || !userMatch) return;

        const text = messageMatch[1];
        const user = userMatch[1] || "Twitch user";
        const currentSettings = settingsRef.current;
        const speechText = sanitizeForSpeech(text, currentSettings.removeEmojis);
        const blockedWordList = currentSettings.blockedWords.toLowerCase().split("\n").map((word) => word.trim()).filter(Boolean);
        const blockedUserList = currentSettings.blockedUsers.toLowerCase().split("\n").map((name) => name.trim()).filter(Boolean);
        const normalizedUser = user.toLowerCase();
        const isTemporarilyMuted = currentSettings.temporaryMutedUsers.some((item) =>
          item.user === normalizedUser && item.expiresAt > Date.now()
        );
        const isMutedUser = blockedUserList.includes(normalizedUser) || isTemporarilyMuted;
        const isBot = /bot$/i.test(user) || isMutedUser;
        const isCommand = text.startsWith("!") || text.startsWith("/");
        const isBlocked = blockedWordList.some((word) => text.toLowerCase().includes(word));
        const containsLink = /(?:https?:\/\/|www\.)\S+/i.test(text);
        if (
          isBlocked
          || isMutedUser
          || (currentSettings.ignoreBots && isBot)
          || (currentSettings.ignoreCommands && isCommand)
          || (currentSettings.ignoreLinks && containsLink)
          || (currentSettings.ignoreEmojiOnly && isEmojiOnly(text))
        ) return;

        if (currentSettings.ignoreRepeated) {
          const now = Date.now();
          const duplicateKey = `${normalizedUser}:${text.toLowerCase()}`;
          recentMessagesRef.current.forEach((time, key) => {
            if (now - time > currentSettings.duplicateWindow * 1000) recentMessagesRef.current.delete(key);
          });
          const previous = recentMessagesRef.current.get(duplicateKey);
          if (previous && now - previous < currentSettings.duplicateWindow * 1000) return;
          recentMessagesRef.current.set(duplicateKey, now);
        }

        const newMessage: ChatMessage = {
          id: Date.now() + Math.random(),
          user,
          text,
          color: colorMatch?.[1] || "#a875ff",
          time: new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }),
          badge: badgesMatch?.[1]?.includes("moderator") ? "MOD" : badgesMatch?.[1]?.includes("vip") ? "VIP" : undefined,
          speechStatus: !currentSettings.muted && speechText ? "pending" : undefined,
        };
        setMessages((current) => [
          ...(currentSettings.maxQueue > 1 ? current.slice(-(currentSettings.maxQueue - 1)) : []),
          newMessage,
        ]);
        if (!currentSettings.muted && speechText) {
          const formattedText = currentSettings.template.replace("{user}", user).replace("{msg}", speechText);
          speechQueueRef.current.push({
            messageId: newMessage.id,
            text: formattedText,
            rate: currentSettings.rate,
            pitch: currentSettings.pitch,
            volume: currentSettings.volume,
            voiceURI: currentSettings.voice,
          });
          refreshQueueMetrics();
          processSpeechQueueRef.current();
        }
      });
    });

        socket.addEventListener("error", () => {
          if (!active || currentSocket !== socket) return;
          setConnectionState("error");
          setConnectionError("Não foi possível abrir o chat público da Twitch; tentando reconectar.");
          socket.close();
        });
        socket.addEventListener("close", () => {
          if (!active || currentSocket !== socket) return;
          scheduleReconnect();
        });
      } catch {
        setConnectionError("Não foi possível abrir o chat público da Twitch; tentando reconectar.");
        scheduleReconnect();
      }
    }

    connectSocket();
    return () => {
      active = false;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      currentSocket?.close();
    };
  }, [activeChannel, connected, connectionVersion, recordOutage, refreshQueueMetrics]);

  function connect() {
    const cleanChannel = channel.trim().toLowerCase().replace(/^https?:\/\/(www\.)?twitch\.tv\//, "").split(/[/?#]/)[0];
    if (!cleanChannel) return;
    if (cleanChannel !== activeChannel) {
      everConnectedRef.current = false;
      disconnectStartedAtRef.current = null;
      setConnectionLostAt(null);
      setConnectionWarning("");
    }
    setChannel(cleanChannel);
    setActiveChannel(cleanChannel);
    setMessages([]);
    setConnected(true);
    setConnectionState("connecting");
    setConnectionError("");
    setConnectionVersion((version) => version + 1);
  }

  function resetVoice() {
    setVoice(availableVoices[0]?.voiceURI || "");
    setTemplate("{msg}");
    setRate(1.1);
    setPitch(1);
    setVolume(0.9);
  }

  function tryVoice() {
    void speak(template.replace("{user}", "TwitchVoice").replace("{msg}", "Este é um teste de voz para a sua live."), rate, pitch, volume, voice)
      .catch(() => setSpeechError("O teste de voz não pôde ser narrado."));
  }

  function copyOverlayUrl() {
    const params = new URLSearchParams({
      channel: activeChannel || channel,
      voiceURI: voice,
      voiceName: availableVoices.find((item) => item.voiceURI === voice)?.name || "",
      voiceLang: availableVoices.find((item) => item.voiceURI === voice)?.lang || "pt-BR",
      rate: String(rate),
      pitch: String(pitch),
      volume: String(volume),
      template,
      muted: String(muted),
      blockedUsers: blockedUsers.split("\n").filter(Boolean).join(","),
      blockedWords: blockedWords.split("\n").filter(Boolean).join(","),
      ignoreCommands: String(ignoreCommands),
      removeEmojis: String(removeEmojis),
      ignoreLinks: String(ignoreLinks),
      ignoreRepeated: String(ignoreRepeated),
      ignoreEmojiOnly: String(ignoreEmojiOnly),
      duplicateWindow: String(duplicateWindow),
      temporaryMutedUsers: JSON.stringify(temporaryMutedUsers),
    });
    void navigator.clipboard.writeText(`${window.location.origin}/overlay?${params.toString()}`);
  }

  function exportSettings() {
    const selectedVoice = availableVoices.find((item) => item.voiceURI === voice);
    const settings = {
      muted,
      theme,
      ignoreBots,
      maxQueue,
      template,
      rate,
      pitch,
      volume,
      voiceURI: voice,
      voiceName: selectedVoice?.name || "",
      voiceLang: selectedVoice?.lang || "pt-BR",
      blockedWords,
      blockedUsers,
      temporaryMutedUsers,
      muteDuration,
      ignoreCommands,
      removeEmojis,
      ignoreLinks,
      ignoreRepeated,
      ignoreEmojiOnly,
      duplicateWindow,
      autoScroll,
      queuePaused,
    };
    const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(settings, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = "twitchvoice-settings.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    setSettingsFeedback("Configurações exportadas.");
  }

  async function importSettings(file: File | undefined) {
    if (!file) return;
    try {
      const parsed: unknown = JSON.parse(await file.text());
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("O arquivo não contém um objeto de configurações.");
      }
      const stored = parsed as Record<string, unknown>;
      const booleanKeys = [
        "muted", "ignoreBots", "ignoreCommands", "removeEmojis",
        "ignoreLinks", "ignoreRepeated", "ignoreEmojiOnly", "autoScroll", "queuePaused",
      ];
      if (booleanKeys.some((key) => typeof stored[key] !== "boolean")) {
        throw new Error("Há opções booleanas inválidas no arquivo.");
      }
      if (
        typeof stored.template !== "string"
        || typeof stored.voiceURI !== "string"
        || typeof stored.blockedWords !== "string"
        || typeof stored.blockedUsers !== "string"
        || !Array.isArray(stored.temporaryMutedUsers)
        || (stored.muteDuration !== "hour" && stored.muteDuration !== "day" && stored.muteDuration !== "permanent")
      ) {
        throw new Error("O arquivo está incompleto ou contém opções inválidas.");
      }
      const numberRanges: Record<string, [number, number]> = {
        rate: [0.5, 2],
        pitch: [0.5, 2],
        volume: [0, 1],
        maxQueue: [1, 99],
        duplicateWindow: [1, 120],
      };
      for (const [key, [min, max]] of Object.entries(numberRanges)) {
        if (typeof stored[key] !== "number" || stored[key] < min || stored[key] > max) {
          throw new Error(`O valor de ${key} está fora do intervalo permitido.`);
        }
      }
      const temporaryMutes = stored.temporaryMutedUsers.filter((item): item is TemporaryMute =>
        item !== null
        && typeof item === "object"
        && typeof item.user === "string"
        && typeof item.expiresAt === "number"
        && item.expiresAt > Date.now()
      );
      if (temporaryMutes.length !== stored.temporaryMutedUsers.length) {
        throw new Error("A lista de silenciamentos temporários contém dados inválidos.");
      }

      setMuted(stored.muted as boolean);
      if (stored.theme === "dark" || stored.theme === "light") setTheme(stored.theme);
      setIgnoreBots(stored.ignoreBots as boolean);
      setIgnoreCommands(stored.ignoreCommands as boolean);
      setRemoveEmojis(stored.removeEmojis as boolean);
      setIgnoreLinks(stored.ignoreLinks as boolean);
      setIgnoreRepeated(stored.ignoreRepeated as boolean);
      setIgnoreEmojiOnly(stored.ignoreEmojiOnly as boolean);
      setAutoScroll(stored.autoScroll as boolean);
      queuePausedRef.current = stored.queuePaused as boolean;
      setQueuePaused(stored.queuePaused as boolean);
      setTemplate(stored.template);
      setVoice(stored.voiceURI);
      setBlockedWords(stored.blockedWords);
      setBlockedUsers(stored.blockedUsers);
      setTemporaryMutedUsers(temporaryMutes);
      setMuteDuration(stored.muteDuration);
      setRate(stored.rate as number);
      setPitch(stored.pitch as number);
      setVolume(stored.volume as number);
      setMaxQueue(stored.maxQueue as number);
      setDuplicateWindow(stored.duplicateWindow as number);
      setSettingsFeedback("Configurações importadas.");
    } catch (error) {
      setSettingsFeedback(error instanceof Error ? `Falha ao importar: ${error.message}` : "Falha ao importar configurações.");
    } finally {
      if (settingsFileRef.current) settingsFileRef.current.value = "";
    }
  }

  return (
    <div className="app-shell" data-theme={theme}>
      <header className="topbar">
        <a className="brand" href="#" aria-label="TwitchVoice início"><span className="brand-mark">◉</span><span>Twitch<span>Voice</span></span></a>
        <div className="connect-form">
          <div className="channel-input"><span className="input-icon">⌕</span><input aria-label="Canal ou URL da Twitch" placeholder="Canal ou URL da Twitch" value={channel} onChange={(event) => setChannel(event.target.value)} onKeyDown={(event) => event.key === "Enter" && connect()} /></div>
          <button className="primary-button" onClick={connect}><span>▶</span> {connected ? "Reconectar" : "Conectar"}</button>
        </div>
        <div className={`connection-status ${connectionState === "connected" ? "is-connected" : ""}`} title={connectionError}><span className="status-dot" />{statusText}</div>
        <button
          className="theme-toggle"
          type="button"
          aria-label={`Ativar tema ${theme === "dark" ? "claro" : "escuro"}`}
          aria-pressed={theme === "light"}
          onClick={() => setTheme((current) => current === "dark" ? "light" : "dark")}
        >
          <span aria-hidden="true">{theme === "dark" ? "☀" : "☾"}</span>
          {theme === "dark" ? "Tema claro" : "Tema escuro"}
        </button>
      </header>

      <main className="main-content">
        <section className="hero">
          <div className="eyebrow"><span className="eyebrow-line" /> TTS PARA STREAMERS</div>
          <h1>Seu chat.<br /><em>Sua voz.</em> Sua live.</h1>
          <p>Transforme as mensagens da sua comunidade em uma experiência viva. Conecte seu canal e deixe o TwitchVoice narrar cada momento.</p>
          <div className="hero-meta"><span><span className="meta-icon">✦</span> Voz natural em tempo real</span><span><span className="meta-icon">◌</span> Privacidade em primeiro lugar</span></div>
        </section>

        <div className="workspace-grid">
          <aside className="settings-card card">
            <div className="card-heading"><div><span className="section-kicker">CONTROLE</span><h2>Configurações</h2></div><span className="gear">⚙</span></div>
            <div className="panel-tabs">
              <button className={panel === "voice" ? "active" : ""} onClick={() => setPanel("voice")}>◉ <span>Voz</span></button>
              <button className={panel === "words" ? "active" : ""} onClick={() => setPanel("words")}>✦ <span>Palavras</span></button>
              <button className={panel === "users" ? "active" : ""} onClick={() => setPanel("users")}>♙ <span>Usuários</span></button>
              <button className={panel === "translate" ? "active" : ""} onClick={() => setPanel("translate")}>文 <span>Traduzir</span></button>
            </div>

            {panel === "voice" && <div className="settings-body">
              <div className="setting-title"><label htmlFor="voice">Voz selecionada</label><button className="reset-button" onClick={resetVoice}>↺ Restaurar</button></div>
              <select id="voice" value={voice} onChange={(event) => setVoice(event.target.value)}>
                {[...azureVoices, ...(availableVoices.length ? availableVoices : fallbackVoices)].map((item) => <option key={item.voiceURI || item.name} value={item.voiceURI}>{item.name} ({item.lang})</option>)}
              </select>
              <p className="helper-text voice-help">{availableVoices.length ? "Vozes instaladas no seu navegador e sistema." : "Nenhuma voz carregada ainda. Clique novamente em Ouvir exemplo."}</p>
              <label className="field-label" htmlFor="template">Formato da mensagem <span title="Use {user} e {msg}">ⓘ</span></label>
              <input id="template" value={template} onChange={(event) => setTemplate(event.target.value)} placeholder="{user} disse: {msg}" />
              <div className="range-field"><div><label htmlFor="rate">Velocidade</label><output>{rate.toFixed(1)}x</output></div><input id="rate" type="range" min="0.5" max="2" step="0.1" value={rate} onChange={(event) => setRate(Number(event.target.value))} /></div>
              <div className="range-field"><div><label htmlFor="pitch">Tom</label><output>{pitch.toFixed(1)}</output></div><input id="pitch" type="range" min="0.5" max="2" step="0.1" value={pitch} onChange={(event) => setPitch(Number(event.target.value))} /></div>
              <div className="range-field"><div><label htmlFor="volume">Volume</label><output>{Math.round(volume * 100)}%</output></div><input id="volume" type="range" min="0" max="1" step="0.05" value={volume} onChange={(event) => setVolume(Number(event.target.value))} /></div>
              <button className="secondary-button full-width" onClick={tryVoice}>▷ Ouvir exemplo</button>
            </div>}
            {panel === "words" && <div className="settings-body"><label className="field-label" htmlFor="blocked-words">Palavras bloqueadas</label><textarea id="blocked-words" value={blockedWords} onChange={(event) => setBlockedWords(event.target.value)} /><p className="helper-text">Uma palavra por linha. Mensagens contendo esses termos não serão narradas.</p></div>}
            {panel === "users" && <div className="settings-body">
              <label className="field-label" htmlFor="blocked-users">Usuários ignorados permanentemente</label>
              <textarea id="blocked-users" value={blockedUsers} onChange={(event) => setBlockedUsers(event.target.value)} />
              <label className="field-label" htmlFor="mute-duration">Duração do mute rápido</label>
              <select id="mute-duration" value={muteDuration} onChange={(event) => setMuteDuration(event.target.value as MuteDuration)}>
                <option value="hour">1 hora</option>
                <option value="day">24 horas</option>
                <option value="permanent">Até desmutar manualmente</option>
              </select>
              <p className="helper-text">Use “Mutar” ao lado de uma mensagem. Mutes temporários expiram automaticamente.</p>
              {mutedUserNames.length > 0 && <div className="muted-user-list">
                {mutedUserNames.map((user) => {
                  const temporaryMute = temporaryMutedUsers.find((item) => item.user === user);
                  return <div key={user}><span>{user}{temporaryMute ? ` · até ${new Date(temporaryMute.expiresAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}` : " · permanente"}</span><button onClick={() => unmuteUser(user)}>Desmutar</button></div>;
                })}
              </div>}
            </div>}
            {panel === "translate" && <div className="settings-body"><label className="field-label" htmlFor="language">Idioma de saída</label><select id="language"><option>Português (Brasil)</option><option>English (USA)</option><option>Español</option></select><div className="toggle-row"><span>Traduzir mensagens automaticamente</span><button className={`toggle ${translated ? "on" : ""}`} onClick={() => setTranslated(!translated)} aria-label="Ativar tradução"><span /></button></div><p className="helper-text">A tradução será aplicada antes da leitura da mensagem.</p></div>}

            <div className="preferences">
              <div className="preferences-title">PREFERÊNCIAS RÁPIDAS</div>
              <Toggle label="Auto-scroll do chat" value={autoScroll} onChange={setAutoScroll} />
              <Toggle label="Ignorar bots" value={ignoreBots} onChange={setIgnoreBots} />
              <Toggle label="Ignorar comandos (!/)" value={ignoreCommands} onChange={setIgnoreCommands} />
              <Toggle label="Retirar emojis da narração" value={removeEmojis} onChange={setRemoveEmojis} />
              <Toggle label="Ignorar mensagens com links" value={ignoreLinks} onChange={setIgnoreLinks} />
              <Toggle label="Ignorar mensagens repetidas" value={ignoreRepeated} onChange={setIgnoreRepeated} />
              <Toggle label="Ignorar mensagens só com emojis" value={ignoreEmojiOnly} onChange={setIgnoreEmojiOnly} />
              {ignoreRepeated && <div className="queue-limit"><label htmlFor="duplicate-window">Janela de repetição (s)</label><input id="duplicate-window" type="number" min="1" max="120" value={duplicateWindow} onChange={(event) => setDuplicateWindow(Math.max(1, Math.min(120, Number(event.target.value) || 1)))} /></div>}
              <div className="queue-limit"><span>Mensagens no histórico</span><input type="number" min="1" max="99" value={maxQueue} onChange={(event) => setMaxQueue(Math.max(1, Math.min(99, Number(event.target.value) || 1)))} /></div>
              <div className="settings-transfer">
                <button className="secondary-button" onClick={exportSettings}>Exportar configurações</button>
                <button className="secondary-button" onClick={() => settingsFileRef.current?.click()}>Importar configurações</button>
                <input ref={settingsFileRef} type="file" accept="application/json,.json" hidden onChange={(event) => void importSettings(event.target.files?.[0])} />
                {settingsFeedback && <small role="status">{settingsFeedback}</small>}
              </div>
            </div>
          </aside>

          <section className="chat-card card">
            <div className="chat-heading"><div><span className="section-kicker">MONITORAMENTO</span><div className="chat-title-row"><h2>Feed do chat</h2><span className="live-pill"><span /> AO VIVO</span></div></div><div className="chat-actions"><button title="Copiar URL configurada para OBS" onClick={copyOverlayUrl}>OBS</button><button title="Limpar chat" onClick={() => setMessages([])}>⌫</button></div></div>
            <div className="chat-status"><div className={`sound-orb ${connectionState === "connected" ? "active" : ""}`}><span>{muted ? "◌" : "◉"}</span></div><div><strong>{connectionState === "connected" ? `Ouvindo #${activeChannel}` : connectionState === "error" ? "Falha ao conectar" : connectionState === "reconnecting" ? `Reconectando #${activeChannel}` : connected ? `Conectando #${activeChannel}` : "Aguardando conexão"}</strong><p>{speechError || connectionError || (connectionState === "connected" ? "As mensagens novas serão lidas automaticamente." : "Conecte um canal da Twitch para começar.")}</p></div><button className={`mute-button ${muted ? "muted" : ""}`} onClick={() => setMuted(!muted)} title={muted ? "Ativar voz" : "Silenciar voz"}>{muted ? "◌" : "◉"}</button></div>
            {connectionWarning && <div className="connection-warning" role="status">
              {connectionLostAt !== null
                ? `Conexão caiu há ${formatElapsed(connectionClock - connectionLostAt)}. Mensagens durante a interrupção podem ter sido perdidas; o Twitch não fornece histórico retroativo.`
                : connectionWarning}
            </div>}
            {outageLog.length > 0 && <details className="outage-history">
              <summary>Quedas registradas ({outageLog.length})</summary>
              <ul>{[...outageLog].reverse().slice(0, 5).map((outage) => <li key={`${outage.channel}-${outage.disconnectedAt}`}>
                #{outage.channel} · {new Date(outage.reconnectedAt).toLocaleString("pt-BR")} · {formatElapsed(outage.durationMs)}
              </li>)}</ul>
            </details>}
            <div className="chat-toolbar">
              <span>Mensagens recentes</span>
              <div className="queue-controls">
                <button className="queue-action" aria-pressed={queuePaused} onClick={toggleQueuePause} title="A fala atual termina antes da fila pausar">
                  {queuePaused ? "Retomar fila" : "Pausar fila"}
                </button>
                <button className="queue-action" disabled={!failedCount} onClick={retryFailedMessages}>
                  Repetir falhas{failedCount ? ` (${failedCount})` : ""}
                </button>
                <span className="queue-count"><span className="queue-dot" /> Fila: <b>{queueCount}</b> · ~{formatElapsed(queueEtaSeconds * 1000)}{queuePaused ? " · pausada" : ""}</span>
              </div>
            </div>
            {queueEtaSeconds > 180 && <div className="queue-warning" role="status">A fila está acumulada. A estimativa de espera passa de 3 minutos.</div>}
            <div className="message-list">{visibleMessages.length ? visibleMessages.map((message) => {
              const isUserMuted = mutedUserNames.some((user) => user.toLowerCase() === message.user.toLowerCase());
              return <article className="message" key={message.id}>
                <div className="avatar" style={{ background: `${message.color}20`, color: message.color }}>{message.user.slice(0, 1).toUpperCase()}</div>
                <div className="message-content">
                  <div className="message-meta"><strong style={{ color: message.color }}>{message.user}</strong>{message.badge && <span className="badge">{message.badge}</span>}<time>{message.time}</time></div>
                  <p>{translated ? "Esta es una demostración de traducción." : message.text}</p>
                  {message.speechStatus === "failed" && <small className="speech-failed">Falha na narração — use “Repetir falhas”.</small>}
                  {message.speechStatus === "skipped" && <small className="speech-skipped">Removida da fila.</small>}
                </div>
                <div className="message-actions">
                  {message.speechStatus === "pending" && <button className="mute-user-button" onClick={() => removeQueuedMessage(message.id)} title="Remover mensagem da fila">×</button>}
                  <button className="mute-user-button" onClick={() => toggleQuickMute(message.user)} title={isUserMuted ? `Desmutar ${message.user}` : `Mutar ${message.user} ${muteDuration === "permanent" ? "permanentemente" : muteDuration === "hour" ? "por 1 hora" : "por 24 horas"}`}>{isUserMuted ? "Desmutar" : "Mutar"}</button>
                  <button className="speak-message" onClick={() => { const text = sanitizeForSpeech(message.text, removeEmojis); if (text) void speak(text, rate, pitch, volume, voice).catch(() => setSpeechError("A mensagem selecionada não pôde ser narrada.")); }} title="Ler mensagem">▷</button>
                </div>
              </article>;
            }) : <div className="empty-chat"><span>◌</span><p>Nenhuma mensagem visível.</p><small>Ajuste seus filtros ou conecte um canal.</small></div>}</div>
            <div className="chat-footer"><span><span className="footer-dot" /> Sistema operacional</span><span>v1.0.0 · TwitchVoice</span></div>
          </section>
        </div>
      </main>
      <footer className="footer"><span>Feito para quem transforma lives em <em>experiências.</em></span><span>© 2025 TwitchVoice <span className="footer-divider">·</span> Feito com <span className="heart">♥</span> para a comunidade</span></footer>
    </div>
  );
}

function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (value: boolean) => void }) {
  return <div className="toggle-row"><span>{label}</span><button className={`toggle ${value ? "on" : ""}`} onClick={() => onChange(!value)} aria-label={label}><span /></button></div>;
}

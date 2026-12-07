// /blog/settings/[slug] — карточка блога: Обзор / Пост / Промпты / Настройки / Расписание.
// 'use client'. Все данные — через существующие API (blogs, agent-prompts, schedule,
// one-off-posts, blog/posts). Промпты сохраняются точечно (PUT), общие поля — частичным
// PATCH; грязное состояние защищено подтверждением при смене вкладки и beforeunload.
// Вкладка «Расписание»: карточки задач v2 при features.tasksV2 (PATCH по id, POST create,
// run/delete через ConfirmDialog), иначе legacy-редактор слотов (PUT); разовые посты —
// общая секция вне флага.
'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';

import { Badge } from '../../../components/ui/Badge';
import { Button } from '../../../components/ui/Button';
import { LinkButton } from '../../../components/ui/LinkButton';
import { BackButton } from '../../../components/ui/BackButton';
import { useSpaHistory } from '../../../components/ui/useSpaHistory';
import { clearListSnapshot } from '../../../../lib/shared/spaHistory';
import { Card } from '../../../components/ui/Card';
import { ConfirmDialog } from '../../../components/ui/ConfirmDialog';
import { Dialog } from '../../../components/ui/Dialog';
import { EmptyState } from '../../../components/ui/EmptyState';
import { Field, INPUT_CLASS } from '../../../components/ui/Field';
import { SectionHead } from '../../../components/ui/SectionHead';
import { Tabs } from '../../../components/ui/Tabs';
import { Textarea } from '../../../components/ui/Textarea';
import { useToast } from '../../../components/ui/Toast';
import { BLOG_AGENT_IDS } from '../../../../lib/shared/forms';
import { ScheduleTaskDialog, type ScheduleTask } from './ScheduleTaskDialog';

interface BlogCounts {
  posts: number;
  news: number;
  styleSamples: number;
  postsLast7Days: number;
  lastPostAt: string | null;
}

interface BlogDetailDto {
  id: number;
  slug: string;
  name: string;
  profile: string | null;
  hasProfile: boolean;
  tgChatId: string | null;
  stylePreset: 'default' | 'antonov';
  systemPrompt: string | null;
  contextPrompt: string | null;
  sources: string[];
  sourcesCount: number;
  status: 'active' | 'archived';
  counts: BlogCounts;
  lastPostAt: string | null;
  agentPromptsCount: number;
  readyForNews: boolean;
  createdAt: string;
}

interface AgentPromptItem {
  agent: string;
  label: string;
  description: string;
  group: 'content' | 'scout' | 'quality' | 'service';
  defaultPrompt: string;
  prompt: string | null;
  effectivePrompt: string;
  source: 'blog' | 'legacy-blog-system' | 'preset' | 'default';
  isOverridden: boolean;
  updatedAt: string | null;
  maxLength: number;
  editableScope: string;
}

interface ScheduleEntry {
  id: number;
  dayOfWeek: number;
  timeLocal: string;
  timezone: string;
  topic: string;
  variants: number;
  /** null = как в правиле блога; true/false = явный выбор слота. */
  autoPublish: boolean | null;
  /** human | short | reflection; null = автоматический порядок. */
  angle: string | null;
  enabled: boolean;
}

/** GET-ответ аддитивен: TaskDto + сохранённый для Android угол подачи. */
type ScheduleTaskDto = ScheduleTask & { angle: string | null };

interface ScheduleRun {
  id: number;
  scheduleId: number;
  status: 'running' | 'success' | 'error' | 'missed';
  attempts: number;
  postId: number | null;
  message: string;
  startedAt: string;
  finishedAt: string | null;
}

interface OneOffEntry {
  id: number;
  runDate: string;
  timeLocal: string;
  timezone: string;
  topic: string;
  comment: string;
  variants: number;
  autoPublish: boolean;
  /** human | short | reflection; null = автоматический порядок. */
  angle: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface OneOffRun {
  id: number;
  oneOffId: number;
  status: 'running' | 'success' | 'error' | 'missed';
  attempts: number;
  postId: number | null;
  message: string;
  startedAt: string;
  finishedAt: string | null;
}

type RunTone = 'ok' | 'err' | 'warn' | 'dim';

const RUN_STATUS_META: Record<string, { label: string; tone: RunTone }> = {
  success: { label: 'готово', tone: 'ok' },
  error: { label: 'ошибка', tone: 'err' },
  running: { label: 'выполняется', tone: 'dim' },
  missed: { label: 'пропущен', tone: 'warn' },
};

const ANGLE_OPTIONS = [
  { value: 'auto', label: 'как обычно' },
  { value: 'human', label: 'тёплый человеческий' },
  { value: 'short', label: 'короткий факт' },
  { value: 'reflection', label: 'размышление' },
] as const;

function angleValue(value: string | null): string {
  return value ?? 'auto';
}

/** Локальное время запуска вместо сырого UTC ISO. */
function formatRunTime(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Неизвестный статус не ломает историю: показываем код нейтрально. */
function runStatusMeta(status: string): { label: string; tone: RunTone } {
  return Object.hasOwn(RUN_STATUS_META, status)
    ? RUN_STATUS_META[status]
    : { label: status, tone: 'dim' };
}

interface PostItem {
  id: number;
  content: string;
  topic: string | null;
  created_at: string;
}

const TABS = [
  { id: 'overview', label: 'Обзор' },
  { id: 'post', label: 'Пост' },
  { id: 'prompts', label: 'Промпты' },
  { id: 'general', label: 'Настройки' },
  { id: 'schedule', label: 'Расписание' },
];

const GROUP_LABELS: Record<AgentPromptItem['group'], string> = {
  content: 'Контент',
  scout: 'Разведка тем',
  quality: 'Качество',
  service: 'Служебные',
};

const DAY_OPTIONS = [
  { value: 1, label: 'Понедельник' },
  { value: 2, label: 'Вторник' },
  { value: 3, label: 'Среда' },
  { value: 4, label: 'Четверг' },
  { value: 5, label: 'Пятница' },
  { value: 6, label: 'Суббота' },
  { value: 0, label: 'Воскресенье' },
];

function dayLabel(dayOfWeek: number): string {
  return DAY_OPTIONS.find((d) => d.value === dayOfWeek)?.label ?? `день ${dayOfWeek}`;
}

const SOURCE_LABELS: Record<AgentPromptItem['source'], string> = {
  blog: 'кастомный',
  'legacy-blog-system': 'системный промпт',
  preset: 'пресет',
  default: 'по умолчанию',
};

// S4 «Инпуты»: подсказки для таймзон слотов расписания (datalist, прецедент
// chatkey-dl в /rag/chats) и blur-валидация зоны. Кривая зона тихо убивала слот
// в core (blogSchedule.ts) — теперь отказ виден до «Сохранить расписание».
const TZ_SUGGESTIONS = [
  'Europe/Moscow',
  'Europe/Kaliningrad',
  'Europe/Samara',
  'Europe/Yekaterinburg',
  'Asia/Novosibirsk',
  'Asia/Irkutsk',
  'Asia/Vladivostok',
  'Europe/Kyiv',
  'Europe/Minsk',
  'Europe/Berlin',
  'Europe/London',
  'America/New_York',
  'Asia/Tbilisi',
  'Asia/Almaty',
] as const;

const TZ_ERROR = 'неизвестная таймзона — выберите из списка, например Europe/Moscow';

/** null = зона валидна (Intl принимает); иначе — причина для Field error. */
function timezoneError(tz: string): string | null {
  try {
    new Intl.DateTimeFormat('ru', { timeZone: tz });
    return null;
  } catch {
    return TZ_ERROR;
  }
}

// S5: человекочитаемый интервал правила автоматизации (строка состояния вкладки).
function intervalLabel(minutes: number): string {
  if (minutes % 1440 === 0) return 'раз в сутки';
  if (minutes % 60 === 0) return `каждые ${minutes / 60} ч`;
  return `каждые ${minutes} мин`;
}

// tgChatId: числовой id канала (pattern). @username легален для Bot API, но
// publishPost превращает его в NaN — блокируем сохранение до ввода -100….
const CHAT_ID_ERROR =
  'ожидается числовой id канала (например, -100…): publishPost превращает @username в NaN';

function isTgChatIdInvalid(value: string): boolean {
  const v = value.trim();
  return v !== '' && !/^-?\d+$/.test(v);
}

function formatDate(value: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', year: 'numeric' });
}

/** Локальная дата браузера для input[type=date]; пустая строка безопасна. */
function todayInput(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function errorOf(json: unknown, fallback: string): string {
  if (json && typeof json === 'object' && 'error' in json && typeof json.error === 'string') {
    return json.error;
  }
  return fallback;
}

export function BlogDetail({ slug }: { slug: string }) {
  const { toast } = useToast();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // S2 «Back&scroll»: отметка SPA-истории (детальная гасит флаг возврата).
  useSpaHistory(pathname);

  const [blog, setBlog] = useState<BlogDetailDto | null>(null);
  const [prompts, setPrompts] = useState<AgentPromptItem[]>([]);
  const [schedule, setSchedule] = useState<ScheduleEntry[]>([]);
  const [runs, setRuns] = useState<ScheduleRun[]>([]);
  const [oneOffs, setOneOffs] = useState<OneOffEntry[]>([]);
  const [oneOffRuns, setOneOffRuns] = useState<OneOffRun[]>([]);
  const [posts, setPosts] = useState<PostItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Deep link ?tab=<id> (мастер-план §6.7): стартовая вкладка из URL с валидацией
  // против TABS. Dirty-guard переключения не затрагивается — на старте черновиков нет.
  const [tab, setTab] = useState(() => {
    const fromUrl = searchParams.get('tab');
    return fromUrl !== null && TABS.some((t) => t.id === fromUrl) ? fromUrl : 'overview';
  });
  const [pendingTab, setPendingTab] = useState<string | null>(null);

  // general form
  const [name, setName] = useState('');
  const [profile, setProfile] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  // tgChatId-ошибка — после blur (S4): во время ввода минус/цифры не мигают.
  const [tgChatIdTouched, setTgChatIdTouched] = useState(false);
  const [stylePreset, setStylePreset] = useState<'default' | 'antonov'>('default');
  const [sourcesText, setSourcesText] = useState('');
  const [contextPrompt, setContextPrompt] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // S4: какие таймзоны слотов уже блюрились (индекс → true) — ошибка зоны
  // показывается после ухода из поля, а блокирует сохранение любая кривая зона.
  const [tzTouched, setTzTouched] = useState<Record<number, boolean>>({});
  // S5: состояние правила автоматизации блога (вкладка «Расписание»): тумблер
  // автопубликации общий для интервальных прогонов и слотов — показываем честно.
  const [automationRule, setAutomationRule] = useState<{
    enabled: boolean;
    intervalMinutes: number;
    autoPublish: boolean;
  } | null>(null);
  const [automationLoaded, setAutomationLoaded] = useState(false);

  // schedule tasks v2 (features.tasksV2): карточки + модалка; при flag-off ниже
  // остаётся legacy-редактор слотов (PUT) без изменений поведения.
  const [tasksV2, setTasksV2] = useState(false);
  const [tasks, setTasks] = useState<ScheduleTask[]>([]);
  const [taskDialogOpen, setTaskDialogOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<ScheduleTask | null>(null);
  const [runTask, setRunTask] = useState<ScheduleTask | null>(null);
  const [deleteTask, setDeleteTask] = useState<ScheduleTask | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [runOutcome, setRunOutcome] = useState<{
    title: string;
    status: 'success' | 'error';
    message: string;
    postId: number | null;
  } | null>(null);

  // prompts editor
  const [agent, setAgent] = useState('post.writer');
  const [promptDraft, setPromptDraft] = useState('');
  const [promptSaving, setPromptSaving] = useState(false);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const [scheduleDirty, setScheduleDirty] = useState(false);
  const [scheduleSaving, setScheduleSaving] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);

  // разовые праздничные посты
  const [oneOffDate, setOneOffDate] = useState(todayInput);
  const [oneOffTime, setOneOffTime] = useState('09:00');
  const [oneOffTz, setOneOffTz] = useState('Europe/Moscow');
  const [oneOffTopic, setOneOffTopic] = useState('');
  const [oneOffComment, setOneOffComment] = useState('');
  const [oneOffVariants, setOneOffVariants] = useState(1);
  const [oneOffPublish, setOneOffPublish] = useState(true);
  const [oneOffAngle, setOneOffAngle] = useState<string>('auto');
  const [oneOffSaving, setOneOffSaving] = useState(false);
  const [oneOffError, setOneOffError] = useState<string | null>(null);
  const [oneOffDeleteTarget, setOneOffDeleteTarget] = useState<OneOffEntry | null>(null);

  // manual topic post
  const [topic, setTopic] = useState('');
  const [comment, setComment] = useState('');
  const [variants, setVariants] = useState(1);
  const [publishNow, setPublishNow] = useState(false);
  const [publishConfirmOpen, setPublishConfirmOpen] = useState(false);
  const [creatingPost, setCreatingPost] = useState(false);
  const [createdPosts, setCreatedPosts] = useState<Array<{ id: number; variant: number; angle: string }>>([]);
  const [postError, setPostError] = useState<string | null>(null);
  // Причина последнего полного сбоя создания: onConfirm подтверждения читает
  // её после await — postError-стейт за оверлеем диалога невидим, а его
  // значение в замыкании устаревает. Реф позволяет продублировать причину
  // тостом поверх открытого диалога.
  const createFailRef = useRef<string | null>(null);

  const applyBlog = useCallback((b: BlogDetailDto) => {
    setBlog(b);
    setName(b.name);
    setProfile(b.profile ?? '');
    setTgChatId(b.tgChatId ?? '');
    setStylePreset(b.stylePreset);
    setSourcesText(b.sources.join('\n'));
    setContextPrompt(b.contextPrompt ?? '');
  }, []);

  const refreshPrompts = useCallback(async (): Promise<AgentPromptItem[]> => {
    const resp = await fetch(`/api/blogs/${encodeURIComponent(slug)}/agent-prompts`, { cache: 'no-store' });
    if (!resp.ok) return [];
    const data = (await resp.json().catch(() => ({}))) as {
      prompts?: AgentPromptItem[];
      customCount?: number;
    };
    const list = data.prompts ?? [];
    setPrompts(list);
    if (typeof data.customCount === 'number') {
      setBlog((prev) => (prev ? { ...prev, agentPromptsCount: data.customCount! } : prev));
    }
    return list;
  }, [slug]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [blogResp, promptsResp, scheduleResp, oneOffResp, postsResp] = await Promise.all([
        fetch(`/api/blogs/${encodeURIComponent(slug)}`, { cache: 'no-store' }),
        fetch(`/api/blogs/${encodeURIComponent(slug)}/agent-prompts`, { cache: 'no-store' }),
        fetch(`/api/blogs/${encodeURIComponent(slug)}/schedule`, { cache: 'no-store' }),
        fetch(`/api/blogs/${encodeURIComponent(slug)}/one-off-posts`, { cache: 'no-store' }),
        fetch(`/api/blog/posts?limit=5&blog=${encodeURIComponent(slug)}`, { cache: 'no-store' }),
      ]);
      const blogJson = (await blogResp.json().catch(() => ({}))) as { blog?: BlogDetailDto; error?: string };
      if (!blogResp.ok || !blogJson.blog) throw new Error(errorOf(blogJson, 'Не удалось загрузить блог'));
      applyBlog(blogJson.blog);

      const promptsJson = (await promptsResp.json().catch(() => ({}))) as {
        prompts?: AgentPromptItem[];
        error?: string;
      };
      if (promptsResp.ok && promptsJson.prompts) {
        setPrompts(promptsJson.prompts);
        const first = promptsJson.prompts.find((p) => p.agent === agent) ?? promptsJson.prompts[0];
        if (first) {
          setAgent(first.agent);
          setPromptDraft(first.prompt ?? '');
        }
      }

      if (scheduleResp.ok) {
        const data = (await scheduleResp.json().catch(() => ({}))) as {
          schedules?: ScheduleTaskDto[];
          runs?: ScheduleRun[];
          features?: { tasksV2?: boolean };
        };
        const list = data.schedules ?? [];
        setTasks(list);
        setTasksV2(data.features?.tasksV2 === true);
        setSchedule(
          list.map((s) => ({
            ...s,
            autoPublish: s.autoPublish ?? null,
            angle: s.angle ?? null,
          })),
        );
        setRuns(data.runs ?? []);
        setScheduleDirty(false);
        setTzTouched({});
      }

      if (oneOffResp.ok) {
        const data = (await oneOffResp.json().catch(() => ({}))) as {
          oneOffs?: OneOffEntry[];
          runs?: OneOffRun[];
        };
        setOneOffs(data.oneOffs ?? []);
        setOneOffRuns(data.runs ?? []);
      }

      if (postsResp.ok) {
        const data = (await postsResp.json().catch(() => ({}))) as { posts?: PostItem[] };
        setPosts(data.posts ?? []);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось загрузить блог');
    } finally {
      setLoading(false);
    }
  }, [slug, agent, applyBlog]);

  useEffect(() => {
    void load();
    // load зависит от agent только для выбора первого агента; повторный fetch
    // при переключении агента не нужен.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  // S5: состояние правила автоматизации — один fetch при первом открытии вкладки.
  useEffect(() => {
    if (tab !== 'schedule' || automationLoaded || !blog) return;
    setAutomationLoaded(true);
    void (async () => {
      try {
        const r = await fetch('/api/automation');
        if (!r.ok) return;
        const data = (await r.json()) as {
          rules?: Array<{ blogId: number; enabled: boolean; intervalMinutes: number; autoPublish: boolean }>;
        };
        const rule = (data.rules ?? []).find((x) => x.blogId === blog.id) ?? null;
        setAutomationRule(
          rule
            ? { enabled: rule.enabled, intervalMinutes: rule.intervalMinutes, autoPublish: rule.autoPublish }
            : null,
        );
      } catch {
        // Строка состояния — дополнение, не блокер расписания: тихо.
      }
    })();
  }, [tab, automationLoaded, blog]);

  const dirtyGeneral = useMemo(() => {
    if (!blog) return false;
    return (
      name !== blog.name ||
      profile !== (blog.profile ?? '') ||
      tgChatId !== (blog.tgChatId ?? '') ||
      stylePreset !== blog.stylePreset ||
      sourcesText !== blog.sources.join('\n') ||
      contextPrompt !== (blog.contextPrompt ?? '')
    );
  }, [blog, name, profile, tgChatId, stylePreset, sourcesText, contextPrompt]);

  const currentPrompt = prompts.find((p) => p.agent === agent) ?? null;
  const dirtyPrompt = currentPrompt !== null && promptDraft !== (currentPrompt.prompt ?? '');
  const dirty = dirtyGeneral || dirtyPrompt || scheduleDirty;

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const selectAgent = (next: string): void => {
    const item = prompts.find((p) => p.agent === next);
    if (!item) return;
    if (dirtyPrompt) {
      setPendingTab(`prompt:${next}`);
      return;
    }
    setAgent(next);
    setPromptDraft(item.prompt ?? '');
    setPromptError(null);
  };

  const changeTab = (next: string): void => {
    if (next === tab) return;
    if (dirty) {
      setPendingTab(next);
      return;
    }
    setTab(next);
  };

  const discardAndContinue = (): void => {
    const target = pendingTab;
    setPendingTab(null);
    if (!target) return;
    if (target.startsWith('prompt:')) {
      const next = target.slice('prompt:'.length);
      const item = prompts.find((p) => p.agent === next);
      setAgent(next);
      setPromptDraft(item?.prompt ?? '');
      setPromptError(null);
    } else {
      // Сбрасываем все черновики (общие поля, промпт, расписание) и уходим.
      void load();
      setTab(target);
    }
  };

  const saveGeneral = async (): Promise<void> => {
    if (!blog || saving || isTgChatIdInvalid(tgChatId)) return;
    const cleanName = name.trim();
    if (!cleanName) {
      setFormError('Название обязательно');
      return;
    }
    const sources = sourcesText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (sources.length > 20) {
      setFormError('Источников — не больше 20');
      return;
    }
    if (sources.some((s) => !/^https?:\/\//.test(s))) {
      setFormError('Каждый источник — ссылка http(s)');
      return;
    }
    const patch: Record<string, unknown> = {};
    if (cleanName !== blog.name) patch.name = cleanName;
    if (profile !== (blog.profile ?? '')) patch.profile = profile.trim() || null;
    if (tgChatId !== (blog.tgChatId ?? '')) patch.tgChatId = tgChatId.trim();
    if (stylePreset !== blog.stylePreset) patch.stylePreset = stylePreset;
    if (sourcesText !== blog.sources.join('\n')) patch.sources = sources;
    if (contextPrompt !== (blog.contextPrompt ?? '')) patch.contextPrompt = contextPrompt.trim() || null;
    if (Object.keys(patch).length === 0) return;

    setSaving(true);
    setFormError(null);
    try {
      const resp = await fetch(`/api/blogs/${encodeURIComponent(blog.slug)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await resp.json().catch(() => ({}))) as { blog?: BlogDetailDto; error?: string };
      if (!resp.ok || !data.blog) throw new Error(errorOf(data, `HTTP ${resp.status}`));
      applyBlog(data.blog);
      await refreshPrompts();
      // Хаб показывает имя/профиль/статус — его снапшот устарел после rename.
      clearListSnapshot('/blog/settings');
      toast('ok', 'Настройки сохранены');
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Не удалось сохранить');
    } finally {
      setSaving(false);
    }
  };

  // Создание поста. Возвращает успех: частичный сбой (пост создан, публикация
  // не удалась) считается успехом — черновики уже в БД, дубль опасен; полный
  // сбой (!resp.ok) — false, его причину показывает postError, а подтверждение
  // публикации (onConfirm в ConfirmDialog) бросает и оставляет диалог открытым.
  const createPost = async (): Promise<boolean> => {
    if (creatingPost || !blog) return false;
    const cleanTopic = topic.trim();
    if (cleanTopic.length < 3) {
      setPostError('Тема: минимум 3 символа');
      return false;
    }
    setCreatingPost(true);
    setPostError(null);
    setCreatedPosts([]);
    try {
      const resp = await fetch(`/api/blogs/${encodeURIComponent(blog.slug)}/posts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: cleanTopic,
          ...(comment.trim() ? { comment: comment.trim() } : {}),
          variants,
          publishNow,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        error?: string;
        posts?: Array<{ id: number; variant: number; angle: string }>;
        published?: { ok: boolean; error?: string } | null;
      };
      if (!resp.ok) throw new Error(errorOf(data, `HTTP ${resp.status}`));
      setCreatedPosts(data.posts ?? []);
      setTopic('');
      setComment('');
      if (data.published && !data.published.ok) {
        toast('err', `Пост создан, но публикация не удалась: ${data.published.error ?? 'ошибка'}`);
      } else {
        toast('ok', data.published?.ok ? 'Пост создан и опубликован' : 'Черновики созданы');
      }
      // Список постов должен показать новые черновики при возврате «← назад».
      clearListSnapshot('/blog/posts');
      // Успех уже состоялся (пост создан, возможно, опубликован): refetch
      // свежих черновиков — best-effort в собственном тихом catch и не может
      // перевести создание в «false» — reopening диалога толкал бы на
      // повторный POST (дубль черновиков и повторная реальная отправка).
      // Показ поста не критичен для подтверждения создания.
      try {
        const postsResp = await fetch(`/api/blog/posts?limit=5&blog=${encodeURIComponent(blog.slug)}`, { cache: 'no-store' });
        if (postsResp.ok) {
          const postsData = (await postsResp.json().catch(() => ({}))) as { posts?: PostItem[] };
          setPosts(postsData.posts ?? []);
        }
      } catch {
        /* список обновится вручную («обновить») или рефетчем вкладки */
      }
      return true;
    } catch (e) {
      const reason = e instanceof Error ? e.message : 'Не удалось создать пост';
      createFailRef.current = reason;
      setPostError(reason);
      return false;
    } finally {
      setCreatingPost(false);
    }
  };

  const savePrompt = async (): Promise<void> => {
    if (!currentPrompt || promptSaving) return;
    setPromptSaving(true);
    setPromptError(null);
    try {
      const resp = await fetch(`/api/blogs/${encodeURIComponent(slug)}/agent-prompts`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agent: currentPrompt.agent,
          prompt: promptDraft.trim() === '' ? null : promptDraft,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        prompt?: AgentPromptItem;
        error?: string;
      };
      if (!resp.ok || !data.prompt) throw new Error(errorOf(data, `HTTP ${resp.status}`));
      const updated = data.prompt;
      const list = await refreshPrompts();
      const item = list.find((p) => p.agent === updated.agent) ?? updated;
      setPromptDraft(item.prompt ?? '');
      toast('ok', item.isOverridden ? 'Промпт сохранён' : 'Промпт сброшен');
    } catch (e) {
      setPromptError(e instanceof Error ? e.message : 'Не удалось сохранить промпт');
    } finally {
      setPromptSaving(false);
    }
  };

  const resetPrompt = async (): Promise<void> => {
    if (!currentPrompt) return;
    setPromptSaving(true);
    setPromptError(null);
    try {
      const resp = await fetch(`/api/blogs/${encodeURIComponent(slug)}/agent-prompts`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: currentPrompt.agent, prompt: null }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        prompt?: AgentPromptItem;
        error?: string;
      };
      if (!resp.ok || !data.prompt) throw new Error(errorOf(data, `HTTP ${resp.status}`));
      const updated = data.prompt;
      const list = await refreshPrompts();
      const item = list.find((p) => p.agent === updated.agent) ?? updated;
      setPromptDraft(item.prompt ?? '');
      setResetOpen(false);
      toast('ok', 'Возвращён встроенный промпт');
    } catch (e) {
      setPromptError(e instanceof Error ? e.message : 'Не удалось сбросить промпт');
    } finally {
      setPromptSaving(false);
    }
  };

  const updateSlot = (index: number, patch: Partial<ScheduleEntry>): void => {
    setSchedule((prev) => prev.map((s, i) => (i === index ? { ...s, ...patch } : s)));
    setScheduleDirty(true);
  };

  const addSlot = (): void => {
    setSchedule((prev) => {
      const used = new Set(prev.map((s) => s.dayOfWeek));
      const day = [6, 0, 1, 2, 3, 4, 5].find((d) => !used.has(d)) ?? 6;
      return [
        ...prev,
        {
          id: 0,
          dayOfWeek: day,
          timeLocal: '10:00',
          timezone: 'Europe/Moscow',
          topic: '',
          variants: 1,
          autoPublish: null,
          angle: null,
          enabled: true,
        },
      ];
    });
    setScheduleDirty(true);
  };

  const saveSchedule = async (): Promise<void> => {
    if (!blog || scheduleSaving) return;
    // Кривая таймзона не уходит на сервер: молчаливый сбой слота в core.
    if (schedule.some((s) => timezoneError(s.timezone) !== null)) return;
    setScheduleSaving(true);
    try {
      const resp = await fetch(`/api/blogs/${encodeURIComponent(blog.slug)}/schedule`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: schedule }),
      });
      const data = (await resp.json().catch(() => ({}))) as { schedules?: ScheduleTaskDto[]; error?: string };
      if (!resp.ok) throw new Error(errorOf(data, `HTTP ${resp.status}`));
      setSchedule(
        (data.schedules ?? []).map((s) => ({
          ...s,
          autoPublish: s.autoPublish ?? null,
          angle: s.angle ?? null,
        })),
      );
      setScheduleDirty(false);
      setTzTouched({});
      toast('ok', 'Расписание сохранено: сегодняшний уже вышедший выпуск повторно не публикуется');
    } catch (e) {
      toast('err', e instanceof Error ? e.message : 'Не удалось сохранить расписание');
    } finally {
      setScheduleSaving(false);
    }
  };

  // v2: перечитать расписание после мутаций (create/PATCH/DELETE/run) — карточки,
  // runs и legacy-состояние синхронизируются одним GET.
  const refreshSchedule = useCallback(async (): Promise<void> => {
    const resp = await fetch(`/api/blogs/${encodeURIComponent(slug)}/schedule`, { cache: 'no-store' });
    if (!resp.ok) return;
    const data = (await resp.json().catch(() => ({}))) as {
      schedules?: ScheduleTaskDto[];
      runs?: ScheduleRun[];
      features?: { tasksV2?: boolean };
    };
    const list = data.schedules ?? [];
    setTasks(list);
    setTasksV2(data.features?.tasksV2 === true);
    setSchedule(
      list.map((s) => ({
        ...s,
        autoPublish: s.autoPublish ?? null,
        angle: s.angle ?? null,
      })),
    );
    setRuns(data.runs ?? []);
  }, [slug]);

  const onTaskSaved = (): void => {
    setTaskDialogOpen(false);
    toast('ok', editingTask ? 'Задача сохранена' : 'Задача создана');
    void refreshSchedule();
  };

  const runTaskNow = async (): Promise<void> => {
    if (!runTask) return;
    const resp = await fetch(`/api/blogs/${encodeURIComponent(slug)}/schedule/${runTask.id}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      status?: string;
      postId?: number | null;
      message?: string;
      error?: string;
    };
    if (!resp.ok) {
      const message = errorOf(data, `HTTP ${resp.status}`);
      setTaskError(message);
      throw new Error(message); // ConfirmDialog остаётся открытым; ошибка — inline.
    }
    setTaskError(null);
    // 202 приходит уже после выполнения: error-run показываем честно (до
    // утверждения календаря прогоны fail-closed — ожидаемо, не дефект).
    setRunOutcome({
      title: runTask.title,
      status: data.status === 'success' ? 'success' : 'error',
      message: data.message ?? '',
      postId: data.postId ?? null,
    });
    await refreshSchedule();
  };

  const deleteTaskNow = async (): Promise<void> => {
    if (!deleteTask) return;
    const resp = await fetch(`/api/blogs/${encodeURIComponent(slug)}/schedule/${deleteTask.id}`, { method: 'DELETE' });
    const data = (await resp.json().catch(() => ({}))) as { error?: string };
    if (!resp.ok) {
      const message = errorOf(data, `HTTP ${resp.status}`);
      setTaskError(message);
      throw new Error(message);
    }
    setTaskError(null);
    await refreshSchedule();
    toast('ok', 'Задача удалена');
  };

  const createOneOff = async (): Promise<void> => {
    if (!blog || oneOffSaving) return;
    const cleanTopic = oneOffTopic.trim();
    if (cleanTopic.length < 3) {
      setOneOffError('Тема: минимум 3 символа');
      return;
    }
    if (timezoneError(oneOffTz) !== null) {
      setOneOffError(TZ_ERROR);
      return;
    }
    setOneOffSaving(true);
    setOneOffError(null);
    try {
      const resp = await fetch(`/api/blogs/${encodeURIComponent(blog.slug)}/one-off-posts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runDate: oneOffDate,
          timeLocal: oneOffTime,
          timezone: oneOffTz,
          topic: cleanTopic,
          ...(oneOffComment.trim() ? { comment: oneOffComment.trim() } : {}),
          variants: oneOffVariants,
          autoPublish: oneOffPublish,
          angle: oneOffAngle === 'auto' ? null : oneOffAngle,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as { oneOff?: OneOffEntry; error?: string };
      if (!resp.ok || !data.oneOff) throw new Error(errorOf(data, `HTTP ${resp.status}`));
      const created = data.oneOff;
      setOneOffs((prev) =>
        [...prev, created].sort((a, b) =>
          `${a.runDate} ${a.timeLocal}`.localeCompare(`${b.runDate} ${b.timeLocal}`),
        ),
      );
      setOneOffTopic('');
      setOneOffComment('');
      toast(
        'ok',
        oneOffPublish ? 'Разовый пост запланирован и опубликуется' : 'Разовый пост запланирован как черновик',
      );
    } catch (e) {
      setOneOffError(e instanceof Error ? e.message : 'Не удалось запланировать пост');
    } finally {
      setOneOffSaving(false);
    }
  };

  const deleteOneOff = async (): Promise<void> => {
    const target = oneOffDeleteTarget;
    if (!target || !blog) return;
    try {
      const resp = await fetch(
        `/api/blogs/${encodeURIComponent(blog.slug)}/one-off-posts?id=${target.id}`,
        { method: 'DELETE' },
      );
      const data = (await resp.json().catch(() => ({}))) as { error?: string };
      if (!resp.ok) throw new Error(errorOf(data, `HTTP ${resp.status}`));
      setOneOffs((prev) => prev.filter((item) => item.id !== target.id));
      setOneOffDeleteTarget(null);
      toast('ok', 'Разовый пост удалён');
    } catch (e) {
      setOneOffDeleteTarget(null);
      toast('err', e instanceof Error ? e.message : 'Не удалось удалить разовый пост');
    }
  };

  const setArchived = async (archived: boolean): Promise<void> => {
    if (!blog) return;
    setSaving(true);
    try {
      const resp = await fetch(`/api/blogs/${encodeURIComponent(blog.slug)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: archived ? 'archived' : 'active' }),
      });
      const data = (await resp.json().catch(() => ({}))) as { blog?: BlogDetailDto; error?: string };
      if (!resp.ok || !data.blog) throw new Error(errorOf(data, `HTTP ${resp.status}`));
      applyBlog(data.blog);
      setArchiveOpen(false);
      // Архивация меняет фильтр «активных» на хабе — снапшот устарел.
      clearListSnapshot('/blog/settings');
      toast('ok', archived ? 'Блог в архиве' : 'Блог возвращён');
    } catch (e) {
      toast('err', e instanceof Error ? e.message : 'Не удалось изменить статус');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <SectionHead code="blog · studio" title="Загрузка блога…" />
        <Card label="данные"><p className="text-sm text-dim">Читаю настройки, промпты и расписание…</p></Card>
      </div>
    );
  }

  if (error || !blog) {
    return (
      <div className="space-y-4">
        <SectionHead code="blog · studio" title="Блог недоступен" actions={<BackButton fallbackHref="/blog/settings" />} />
        <Card label="ошибка" tone="danger">
          <p className="text-sm text-err">{error ?? 'Блог не найден'}</p>
          <div className="mt-3 flex gap-2">
            <Button onClick={() => void load()}>Повторить</Button>
            <BackButton fallbackHref="/blog/settings" label="Все блоги" />
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SectionHead
        code={`blog · ${blog.slug}`}
        title={blog.name}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={blog.status === 'archived' ? 'dim' : blog.readyForNews ? 'ok' : 'warn'}>
              {blog.status === 'archived' ? 'архив' : blog.readyForNews ? 'готов к news' : 'нужна настройка'}
            </Badge>
            <span>{blog.hasProfile ? `профиль: ${blog.profile}` : 'профиль не задан'}</span>
            <span>· RSS: {blog.sourcesCount}</span>
            <span>· промпты: {blog.agentPromptsCount}/{BLOG_AGENT_IDS.length}</span>
          </span>
        }
        actions={
          <BackButton fallbackHref="/blog/settings" />
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs tabs={TABS} active={tab} onChange={changeTab} label="Разделы блога" />
        {dirty ? <Badge tone="warn">есть несохранённые изменения</Badge> : null}
      </div>

      {tab === 'overview' ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: 'посты', value: blog.counts.posts },
              { label: 'за 7 дней', value: blog.counts.postsLast7Days },
              { label: 'новости', value: blog.counts.news },
              { label: 'стиль', value: blog.counts.styleSamples },
            ].map((s) => (
              <Card key={s.label} label={s.label}>
                <div className="font-mono text-2xl font-semibold tabular-nums text-ink">{s.value}</div>
              </Card>
            ))}
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card label="готовность">
              <ul className="space-y-2 text-sm">
                <li className="flex items-center justify-between gap-3">
                  <span>Профиль голоса</span>
                  <Badge tone={blog.hasProfile ? 'ok' : 'err'}>{blog.hasProfile ? 'есть' : 'не задан'}</Badge>
                </li>
                <li className="flex items-center justify-between gap-3">
                  <span>RSS-источники</span>
                  <Badge tone={blog.sourcesCount > 0 ? 'ok' : 'err'}>{blog.sourcesCount}</Badge>
                </li>
                <li className="flex items-center justify-between gap-3">
                  <span>Кастомные промпты</span>
                  <Badge tone={blog.agentPromptsCount > 0 ? 'accent' : 'dim'}>{blog.agentPromptsCount}/{BLOG_AGENT_IDS.length}</Badge>
                </li>
                <li className="flex items-center justify-between gap-3">
                  <span>Последний пост</span>
                  <span className="text-dim">{formatDate(blog.lastPostAt)}</span>
                </li>
              </ul>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" onClick={() => changeTab('prompts')}>Промпты агентов</Button>
                <Button size="sm" onClick={() => changeTab('general')}>Общие настройки</Button>
                <LinkButton
                  href={`/blog/news?blog=${encodeURIComponent(blog.slug)}`}
                  variant="ghost"
                  size="sm"
                >
                  Запустить news
                </LinkButton>
              </div>
            </Card>

            <Card label="последние посты">
              {posts.length === 0 ? (
                <EmptyState title="Постов пока нет" hint="Создайте пост по теме или запустите news-пайплайн." />
              ) : (
                <ul className="space-y-2 text-sm">
                  {posts.map((p) => (
                    <li key={p.id} className="flex items-start justify-between gap-3">
                      <Link href={`/blog/posts/${p.id}`} className="line-clamp-2 text-dim hover:text-ink">
                        <span className="text-accent">#{p.id}</span> {p.topic ?? p.content.slice(0, 80)}
                      </Link>
                      <span className="shrink-0 text-xs text-dim">{formatDate(p.created_at)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          <Card label="последние запуски расписания">
            {runs.length === 0 ? (
              <p className="text-sm text-dim">Запусков пока не было.</p>
            ) : (
              <ul className="space-y-2 text-xs">
                {runs.slice(0, 10).map((r) => {
                  const meta = runStatusMeta(r.status);
                  const slot = schedule.find((s) => s.id === r.scheduleId);
                  return (
                    <li key={r.id} className="flex flex-wrap items-center gap-2">
                      {/* running ≠ ошибка: «выполняется» — нейтрально, missed — warn. */}
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                      {slot ? (
                        <span className="font-mono text-[11px] text-dim">
                          {DAY_OPTIONS.find((d) => d.value === slot.dayOfWeek)?.label ?? '—'}{' '}
                          {slot.timeLocal} · {slot.timezone}
                        </span>
                      ) : null}
                      <span className="text-dim">{formatRunTime(r.startedAt)}</span>
                      {r.attempts > 0 ? <span>попыток: {r.attempts}</span> : null}
                      <span className="text-dim">{r.message}</span>
                      {r.postId ? <Link className="text-accent hover:underline" href={`/blog/posts/${r.postId}`}>#{r.postId}</Link> : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          <Card label="архив" tone={blog.status === 'archived' ? 'warn' : 'default'}>
            <p className="text-sm text-dim">
              {blog.status === 'archived'
                ? 'Блог в архиве: полная пауза. Селекторы, автоматизация и расписание его не используют; пропущенные за паузу выпуски не догоняются после возврата.'
                : 'Архивация скрывает блог из селекторов и останавливает автогенерацию. Это полная пауза: после возврата пропущенные выпуски не догоняются. Данные не удаляются.'}
            </p>
            <Button className="mt-3" variant={blog.status === 'archived' ? 'primary' : 'danger'} onClick={() => setArchiveOpen(true)}>
              {blog.status === 'archived' ? 'Вернуть из архива' : 'Архивировать блог'}
            </Button>
          </Card>
        </div>
      ) : null}

      {tab === 'post' ? (
        <div className="grid gap-4 lg:grid-cols-[1.2fr_0.8fr]">
          <Card label="новый пост по теме">
            <div className="space-y-3">
              <Field id="manual-topic" label="Тема" hint="Праздник, объявление, важная дата. Без RSS.">
                <input
                  className={`${INPUT_CLASS} w-full`}
                  value={topic}
                  maxLength={500}
                  onChange={(e) => setTopic(e.target.value)}
                  placeholder="Рождественская служба 7 января"
                  disabled={creatingPost}
                />
              </Field>
              <Field id="manual-comment" label="Комментарий автора (необязательно)" hint="Что обязательно упомянуть: время, место, детали, тон.">
                <Textarea value={comment} onValueChange={setComment} max={1000} rows={4} disabled={creatingPost} />
              </Field>
              <div className="flex flex-wrap items-center gap-3 text-sm text-dim">
                <label className="flex items-center gap-2">
                  вариантов:
                  <select
                    aria-label="Количество вариантов"
                    className={INPUT_CLASS}
                    value={variants}
                    onChange={(e) => setVariants(Number(e.target.value))}
                    disabled={creatingPost}
                  >
                    <option value={1}>1</option>
                    <option value={2}>2</option>
                    <option value={3}>3</option>
                  </select>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={publishNow}
                    onChange={(e) => setPublishNow(e.target.checked)}
                    className="accent-accent"
                    disabled={creatingPost}
                  />
                  сразу опубликовать первый вариант
                </label>
              </div>
              {publishNow ? (
                <p className="rounded-md border border-warn/40 bg-warn/10 p-2 text-xs text-warn">
                  Первый вариант уйдёт в Telegram-канал блога{blog.tgChatId ? ` (${blog.tgChatId})` : ' (общий канал)'}.
                </p>
              ) : null}
              {postError ? <p role="alert" className="text-xs text-err">{postError}</p> : null}
              <Button
                variant="primary"
                onClick={() => {
                  if (publishNow) {
                    setPublishConfirmOpen(true);
                    return;
                  }
                  void createPost();
                }}
                disabled={creatingPost || topic.trim().length < 3}
                loading={creatingPost}
              >
                Создать пост
              </Button>
              {createdPosts.length > 0 ? (
                <div className="rounded-md border border-line bg-surface-2 p-3 text-sm">
                  <p className="text-dim">Созданные варианты:</p>
                  <ul className="mt-1 space-y-1">
                    {createdPosts.map((p) => (
                      <li key={p.id}>
                        <Link href={`/blog/posts/${p.id}`} className="text-accent hover:underline">#{p.id}</Link>{' '}
                        <span className="text-dim">· вариант {p.variant + 1} · {p.angle}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          </Card>
          <Card label="как это работает">
            <p className="text-sm leading-relaxed text-dim">
              Пост пишется агентом «Автор по теме»: канал, подпись, табу, контекст блога и угол
              варианта добавляются автоматически. Без галочки публикации остаются черновики —
              их можно проверить и отправить из «Постов».
            </p>
            <p className="mt-3 text-xs leading-relaxed text-dim">
              Если нужен регулярный поток, настройте расписание: слоты создают черновики по теме
              или регулярный пост блога.
            </p>
          </Card>
        </div>
      ) : null}

      {tab === 'prompts' ? (
        <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
          <Card label="агенты">
            <div className="space-y-3">
              {(['content', 'scout', 'quality', 'service'] as const).map((group) => {
                const items = prompts.filter((p) => p.group === group);
                if (items.length === 0) return null;
                return (
                  <div key={group}>
                    <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-dim">{GROUP_LABELS[group]}</div>
                    <div className="space-y-1">
                      {items.map((p) => (
                        <button
                          key={p.agent}
                          type="button"
                          onClick={() => selectAgent(p.agent)}
                          className={`w-full rounded-md border px-2 py-1.5 text-left text-xs transition-colors ${
                            p.agent === agent
                              ? 'border-accent-dim bg-accent/10 text-ink'
                              : 'border-line text-dim hover:border-accent-dim hover:text-ink'
                          }`}
                        >
                          <span className="flex items-center justify-between gap-2">
                            <span>{p.label}</span>
                            {p.isOverridden ? <span className="text-accent">•</span> : null}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>

          <Card
            label={currentPrompt ? `${currentPrompt.label} · ${SOURCE_LABELS[currentPrompt.source]}` : 'промпт'}
            actions={
              currentPrompt ? (
                <Badge tone={currentPrompt.isOverridden ? 'accent' : 'dim'}>
                  {currentPrompt.isOverridden ? 'кастомный' : 'встроенный'}
                </Badge>
              ) : null
            }
          >
            {currentPrompt ? (
              <div className="space-y-3">
                <p className="text-sm text-dim">{currentPrompt.description}</p>
                <p className="rounded-md border border-line bg-surface-2 p-2 text-xs leading-relaxed text-dim">
                  Меняется: {currentPrompt.editableScope}
                </p>
                <Field
                  id="agent-prompt"
                  label="Текст промпта"
                  hint="Пустое поле = сброс к встроенному. Динамические данные и JSON-контракт добавляются автоматически."
                  error={promptError ?? undefined}
                >
                  <Textarea
                    value={promptDraft}
                    onValueChange={setPromptDraft}
                    max={currentPrompt.maxLength}
                    rows={12}
                    placeholder={currentPrompt.defaultPrompt}
                    disabled={promptSaving}
                  />
                </Field>
                {currentPrompt.agent === 'post.writer' ? (
                  <p className="text-xs text-warn">
                    Для автора поста явный промпт отключает few-shot примеры стиля; канал, подпись и контекст
                    добавляются автоматически.
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <Button variant="primary" onClick={() => void savePrompt()} disabled={!dirtyPrompt || promptSaving || promptDraft.length > currentPrompt.maxLength} loading={promptSaving}>
                    Сохранить промпт
                  </Button>
                  <Button onClick={() => setPromptDraft(currentPrompt.prompt ?? '')} disabled={!dirtyPrompt || promptSaving}>
                    Отменить правки
                  </Button>
                  <Button variant="ghost" onClick={() => setPreviewOpen(true)}>
                    Предпросмотр
                  </Button>
                  {currentPrompt.isOverridden ? (
                    <Button variant="danger" onClick={() => setResetOpen(true)} disabled={promptSaving}>
                      Сбросить к встроенному
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <p className="text-sm text-dim">Промпты не загрузились — обновите страницу.</p>
            )}
          </Card>
        </div>
      ) : null}

      {tab === 'general' ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card label="основное">
            <div className="space-y-3">
              <Field id="blog-name" label="Название">
                <input className={`${INPUT_CLASS} w-full`} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} disabled={saving} />
              </Field>
              <Field id="blog-profile" label="Профиль голоса" hint="Имя профиля из /chat; пусто = без профиля.">
                <input className={`${INPUT_CLASS} w-full`} value={profile} maxLength={100} onChange={(e) => setProfile(e.target.value)} disabled={saving} />
              </Field>
              <Field
                id="blog-tg"
                label="Telegram chat_id"
                hint="числовой id канала, например -1001234567890 (t.me/c/1234567890 → -1001234567890). Пусто = общий канал из env."
                error={tgChatIdTouched && isTgChatIdInvalid(tgChatId) ? CHAT_ID_ERROR : undefined}
              >
                <input
                  className={`${INPUT_CLASS} w-full`}
                  value={tgChatId}
                  maxLength={100}
                  pattern="-?\d+"
                  onBlur={() => setTgChatIdTouched(true)}
                  onChange={(e) => setTgChatId(e.target.value)}
                  disabled={saving}
                />
              </Field>
              <Field id="blog-style" label="Пресет стиля">
                <select className={`${INPUT_CLASS} w-full`} value={stylePreset} onChange={(e) => setStylePreset(e.target.value as 'default' | 'antonov')} disabled={saving}>
                  <option value="default">По умолчанию (профиль + примеры)</option>
                  <option value="antonov">Антонов</option>
                </select>
              </Field>
            </div>
          </Card>

          <Card label="контекст и источники">
            <div className="space-y-3">
              <Field id="blog-context" label="Контекст блога" hint="Постоянные факты, аудитория, тон. Подмешивается к постам.">
                <Textarea value={contextPrompt} onValueChange={setContextPrompt} max={8000} rows={6} disabled={saving} />
              </Field>
              <Field id="blog-sources" label="RSS-источники" hint="По одной ссылке в строке. Пусто = источники не заданы.">
                <Textarea value={sourcesText} onValueChange={setSourcesText} max={12000} rows={5} disabled={saving} />
              </Field>
            </div>
          </Card>

          <div className="lg:col-span-2">
            {formError ? <p role="alert" className="mb-2 text-sm text-err">{formError}</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                onClick={() => void saveGeneral()}
                disabled={!dirtyGeneral || saving || isTgChatIdInvalid(tgChatId)}
                loading={saving}
              >
                Сохранить настройки
              </Button>
              <Button
                onClick={() => {
                  setName(blog.name);
                  setProfile(blog.profile ?? '');
                  setTgChatId(blog.tgChatId ?? '');
                  setTgChatIdTouched(false);
                  setStylePreset(blog.stylePreset);
                  setSourcesText(blog.sources.join('\n'));
                  setContextPrompt(blog.contextPrompt ?? '');
                  setFormError(null);
                }}
                disabled={!dirtyGeneral || saving}
              >
                Отменить правки
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'schedule' ? (
        <div className="space-y-4">
          {tasksV2 ? (
            <>
              {taskError ? <p role="alert" className="text-sm text-err">{taskError}</p> : null}
              {runOutcome ? (
                <Card label="ручной прогон" tone={runOutcome.status === 'error' ? 'danger' : 'default'}>
                  <p className={`text-sm ${runOutcome.status === 'error' ? 'text-err' : 'text-ok'}`}>
                    «{runOutcome.title}»:{' '}
                    {runOutcome.status === 'error' ? 'прогон завершился ошибкой' : 'создан черновик'}
                    {runOutcome.postId ? (
                      <>
                        {' — '}
                        <Link className="text-accent hover:underline" href={`/blog/posts/${runOutcome.postId}`}>пост #{runOutcome.postId}</Link>
                      </>
                    ) : null}
                  </p>
                  {runOutcome.message ? <p className="mt-1 break-words text-xs text-dim">{runOutcome.message}</p> : null}
                  {runOutcome.status === 'error' ? (
                    <p className="mt-1 text-xs text-dim">
                      До утверждения церковного календаря прогоны храмовых задач останавливаются (fail-closed) — это ожидаемо.
                    </p>
                  ) : null}
                </Card>
              ) : null}
              <Card
                label="задачи по расписанию"
                actions={
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => { setEditingTask(null); setTaskError(null); setTaskDialogOpen(true); }}
                    disabled={tasks.length >= 14}
                  >
                    Добавить задачу
                  </Button>
                }
              >
                <p className="text-xs text-dim">
                  Задачи создают черновики по расписанию (окно догона 3 часа). Автопубликация — настройка задачи
                  или правило блога в <Link className="text-accent hover:underline" href="/automation">/automation</Link>.
                </p>
                {tasks.length === 0 ? (
                  <div className="mt-3">
                    <EmptyState title="Задач пока нет" hint="Добавьте задачу: название, инструкции, день и время." />
                  </div>
                ) : (
                  <div className="mt-3 space-y-3">
                    {tasks.map((t) => {
                      const lastRun = runs.find((r) => r.scheduleId === t.id);
                      const lastMeta = lastRun ? runStatusMeta(lastRun.status) : null;
                      return (
                        <div key={t.id} data-testid={`schedule-task-${t.id}`} className="rounded-md border border-line bg-surface-2 p-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium text-ink">{t.title || t.topic || `Задача #${t.id}`}</span>
                            {t.presetKey ? <Badge tone="accent">храмовый пресет</Badge> : null}
                            <Badge tone={t.enabled ? 'ok' : 'dim'}>{t.enabled ? 'включена' : 'выключена'}</Badge>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-dim">
                            <span>{dayLabel(t.dayOfWeek)} · {t.timeLocal} · {t.timezone}</span>
                            <span>модель: {t.model ?? 'По умолчанию'}</span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                            {lastRun && lastMeta ? (
                              <>
                                <Badge tone={lastMeta.tone}>{lastMeta.label}</Badge>
                                <span className="text-dim">{formatRunTime(lastRun.startedAt)}</span>
                                {lastRun.message ? <span className="line-clamp-2 break-words text-dim">{lastRun.message}</span> : null}
                                {lastRun.postId ? (
                                  <Link className="text-accent hover:underline" href={`/blog/posts/${lastRun.postId}`}>
                                    пост #{lastRun.postId}
                                  </Link>
                                ) : null}
                              </>
                            ) : (
                              <span className="text-dim">запусков не было</span>
                            )}
                          </div>
                          <div className="mt-2 flex flex-wrap gap-2">
                            <Button size="sm" onClick={() => { setEditingTask(t); setTaskError(null); setTaskDialogOpen(true); }}>Изменить</Button>
                            <Button size="sm" onClick={() => { setTaskError(null); setRunTask(t); }} disabled={!t.enabled}>Выполнить сейчас</Button>
                            <Button size="sm" variant="danger" onClick={() => { setTaskError(null); setDeleteTask(t); }}>Удалить</Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </Card>
            </>
          ) : (
            <Card label="расписание постов (дни недели)">
              <div className="space-y-4">
                <p className="text-xs text-dim">
                  Слоты запускаются в локальном времени таймзоны (окно догона 3 часа). Публикацию
                  выбирайте у каждого слота: «как у блога» наследует общий тумблер правила, «только
                  черновик» и «публиковать» переопределяют его.
                </p>
                <p className="text-xs text-dim">
                  Интервальная автоматизация:{' '}
                  {automationRule
                    ? `${automationRule.enabled ? 'вкл' : 'выкл'} · ${intervalLabel(automationRule.intervalMinutes)} · автопубликация ${automationRule.autoPublish ? 'вкл' : 'выкл'}`
                    : 'правила нет'}{' '}
                  →{' '}
                  <Link className="text-accent hover:underline" href="/automation">
                    изменить в /automation
                  </Link>
                  . Тумблер правила — только fallback для слотов «как у блога».
                </p>
                {blog.slug !== 'lookatfacts' && !blog.tgChatId ? (
                  <p className="rounded-md border border-warn/40 bg-warn/10 p-2 text-xs text-warn">
                    У блога не задан Telegram chat_id: автопубликация не сработает, посты останутся
                    черновиками. Укажите канал во вкладке «Настройки».
                  </p>
                ) : null}
                {schedule.length === 0 ? (
                  <p className="rounded-md border border-line bg-surface-2 p-3 text-sm text-dim">Слотов нет — добавьте день и время.</p>
                ) : (
                  <div className="space-y-3">
                    {schedule.map((s, i) => (
                      <div key={i} className="rounded-md border border-line bg-surface-2 p-3">
                        {/* S4: контролы слота — Field с per-index id (уникальные
                            aria-цепочки); таймзона — datalist + blur-валидация. */}
                        <div className="flex flex-wrap items-end gap-3">
                          <Field id={`slot-${i}-day`} label="день">
                            <select className={INPUT_CLASS} value={s.dayOfWeek} onChange={(e) => updateSlot(i, { dayOfWeek: Number(e.target.value) })} disabled={scheduleSaving}>
                              {DAY_OPTIONS.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
                            </select>
                          </Field>
                          <Field id={`slot-${i}-time`} label="время">
                            <input type="time" className={INPUT_CLASS} value={s.timeLocal} onChange={(e) => updateSlot(i, { timeLocal: e.target.value })} disabled={scheduleSaving} />
                          </Field>
                          <Field
                            id={`slot-${i}-tz`}
                            label="таймзона"
                            hint="например, Europe/Moscow"
                            error={tzTouched[i] && timezoneError(s.timezone) !== null ? TZ_ERROR : undefined}
                          >
                            <input
                              className={`w-40 ${INPUT_CLASS}`}
                              list="tz-suggestions"
                              value={s.timezone}
                              onBlur={() => setTzTouched((prev) => ({ ...prev, [i]: true }))}
                              onChange={(e) => updateSlot(i, { timezone: e.target.value })}
                              disabled={scheduleSaving}
                            />
                          </Field>
                          <Field id={`slot-${i}-variants`} label="вариантов">
                            <select className={INPUT_CLASS} value={s.variants} onChange={(e) => updateSlot(i, { variants: Number(e.target.value) })} disabled={scheduleSaving}>
                              <option value={1}>1</option><option value={2}>2</option><option value={3}>3</option>
                            </select>
                          </Field>
                          <Field
                            id={`slot-${i}-angle`}
                            label="угол публикации"
                            hint="первый вариант; остальные — по кругу"
                          >
                            <select
                              className={INPUT_CLASS}
                              value={angleValue(s.angle)}
                              onChange={(e) =>
                                updateSlot(i, {
                                  angle: e.target.value === 'auto' ? null : e.target.value,
                                })
                              }
                              disabled={scheduleSaving}
                            >
                              {ANGLE_OPTIONS.map((o) => (
                                <option key={o.value} value={o.value}>{o.label}</option>
                              ))}
                            </select>
                          </Field>
                          <Field id={`slot-${i}-publish`} label="публикация">
                            <select
                              className={INPUT_CLASS}
                              value={s.autoPublish === null ? 'inherit' : s.autoPublish ? 'on' : 'off'}
                              onChange={(e) =>
                                updateSlot(i, {
                                  autoPublish:
                                    e.target.value === 'inherit' ? null : e.target.value === 'on',
                                })
                              }
                              disabled={scheduleSaving}
                            >
                              <option value="inherit">как у блога</option>
                              <option value="on">публиковать</option>
                              <option value="off">только черновик</option>
                            </select>
                          </Field>
                          <label className="flex items-center gap-2 pb-2">
                            <input type="checkbox" checked={s.enabled} onChange={(e) => updateSlot(i, { enabled: e.target.checked })} className="accent-accent" disabled={scheduleSaving} />
                            включён
                          </label>
                          {/* Локальный dirty-черновик до «Сохранить расписание» —
                              подтверждение не нужно: слот вернётся повторным
                              «Добавить слот», а несохранённые правки и так видны. */}
                          <Button
                            variant="danger"
                            size="sm"
                            onClick={() => {
                              setSchedule((prev) => prev.filter((_, idx) => idx !== i));
                              setScheduleDirty(true);
                            }}
                            disabled={scheduleSaving}
                          >
                            Удалить слот
                          </Button>
                        </div>
                        <Field id={`slot-${i}-topic`} label="тема / фокус (пусто = регулярный пост блога)" className="mt-2">
                          <input className={`${INPUT_CLASS} w-full`} value={s.topic} maxLength={500} onChange={(e) => updateSlot(i, { topic: e.target.value })} disabled={scheduleSaving} />
                        </Field>
                      </div>
                    ))}
                    <datalist id="tz-suggestions">
                      {TZ_SUGGESTIONS.map((tz) => (
                        <option key={tz} value={tz} />
                      ))}
                    </datalist>
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button onClick={addSlot} disabled={scheduleSaving || schedule.length >= 14}>Добавить слот</Button>
                  <Button
                    variant="primary"
                    onClick={() => void saveSchedule()}
                    disabled={!scheduleDirty || scheduleSaving || schedule.some((s) => timezoneError(s.timezone) !== null)}
                    loading={scheduleSaving}
                  >
                    Сохранить расписание
                  </Button>
                </div>
              </div>
            </Card>
          )}

          {/* Обе поверхности (v2 и legacy) живут в одной вкладке — разовые посты
              не прячутся за флагом и доступны всегда. */}
          <Card label="разовые посты (праздники)">
            <div className="space-y-4">
              <p className="text-xs text-dim">
                Пост на конкретную дату: праздник, престольный день, объявление. Один раз — без
                недельного повтора. Публикация включается галочкой; без неё останется черновик.
              </p>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Field id="oneoff-date" label="дата">
                  <input
                    type="date"
                    className={`${INPUT_CLASS} w-full`}
                    value={oneOffDate}
                    onChange={(e) => setOneOffDate(e.target.value)}
                    disabled={oneOffSaving}
                  />
                </Field>
                <Field id="oneoff-time" label="время">
                  <input
                    type="time"
                    className={`${INPUT_CLASS} w-full`}
                    value={oneOffTime}
                    onChange={(e) => setOneOffTime(e.target.value)}
                    disabled={oneOffSaving}
                  />
                </Field>
                <Field
                  id="oneoff-tz"
                  label="часовой пояс"
                  hint="IANA-зона: Europe/Moscow"
                  error={timezoneError(oneOffTz) !== null ? TZ_ERROR : undefined}
                >
                  <input
                    className={`${INPUT_CLASS} w-full`}
                    list="tz-suggestions"
                    value={oneOffTz}
                    onChange={(e) => setOneOffTz(e.target.value)}
                    disabled={oneOffSaving}
                  />
                </Field>
                <Field id="oneoff-variants" label="вариантов">
                  <select
                    className={`${INPUT_CLASS} w-full`}
                    value={oneOffVariants}
                    onChange={(e) => setOneOffVariants(Number(e.target.value))}
                    disabled={oneOffSaving}
                  >
                    <option value={1}>1</option>
                    <option value={2}>2</option>
                    <option value={3}>3</option>
                  </select>
                </Field>
                <Field id="oneoff-angle" label="угол публикации">
                  <select
                    className={`${INPUT_CLASS} w-full`}
                    value={oneOffAngle}
                    onChange={(e) => setOneOffAngle(e.target.value)}
                    disabled={oneOffSaving}
                  >
                    {ANGLE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </Field>
              </div>
              <Field id="oneoff-topic" label="тема / фокус">
                <input
                  className={`${INPUT_CLASS} w-full`}
                  value={oneOffTopic}
                  maxLength={500}
                  onChange={(e) => setOneOffTopic(e.target.value)}
                  placeholder="Рождественская служба 7 января"
                  disabled={oneOffSaving}
                />
              </Field>
              <Field
                id="oneoff-comment"
                label="комментарий автора (необязательно)"
                hint="Что обязательно упомянуть: время, место, детали, тон."
              >
                <Textarea
                  value={oneOffComment}
                  onValueChange={setOneOffComment}
                  max={1000}
                  rows={3}
                  disabled={oneOffSaving}
                />
              </Field>
              <label className="flex items-center gap-2 text-sm text-dim">
                <input
                  type="checkbox"
                  checked={oneOffPublish}
                  onChange={(e) => setOneOffPublish(e.target.checked)}
                  className="accent-accent"
                  disabled={oneOffSaving}
                />
                опубликовать автоматически в канал блога
              </label>
              {oneOffPublish && blog.slug !== 'lookatfacts' && !blog.tgChatId ? (
                <p className="text-xs text-warn">
                  Канал не задан — пост сохранится черновиком до настройки chat_id.
                </p>
              ) : null}
              {oneOffError ? <p role="alert" className="text-xs text-err">{oneOffError}</p> : null}
              <Button
                variant="primary"
                onClick={() => void createOneOff()}
                disabled={oneOffSaving || oneOffTopic.trim().length < 3 || timezoneError(oneOffTz) !== null}
                loading={oneOffSaving}
              >
                Запланировать пост
              </Button>

              {oneOffs.length === 0 ? (
                <p className="rounded-md border border-line bg-surface-2 p-3 text-sm text-dim">
                  Разовых постов нет. Праздник появится здесь после планирования.
                </p>
              ) : (
                <ul className="space-y-2">
                  {oneOffs.map((item) => {
                    const last = oneOffRuns.find((run) => run.oneOffId === item.id);
                    const lastMeta = last ? runStatusMeta(last.status) : null;
                    return (
                      <li key={item.id} className="rounded-md border border-line bg-surface-2 p-3">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="font-mono text-xs text-dim">
                              {item.runDate} {item.timeLocal} · {item.timezone}
                            </div>
                            <div className="text-sm text-ink">{item.topic}</div>
                            <div className="text-xs text-dim">
                              {item.autoPublish ? 'публикация вкл' : 'только черновик'} · вариантов{' '}
                              {item.variants}
                              {item.angle ? ` · угол: ${ANGLE_OPTIONS.find((a) => a.value === item.angle)?.label ?? item.angle}` : ''}
                              {last && lastMeta
                                ? ` · ${lastMeta.label}: ${last.message}`
                                : ' · ещё не запускался'}
                              {last?.postId ? (
                                <>
                                  {' · '}
                                  <Link className="text-accent hover:underline" href={`/blog/posts/${last.postId}`}>
                                    пост #{last.postId}
                                  </Link>
                                </>
                              ) : null}
                            </div>
                          </div>
                          <Button
                            variant="danger"
                            size="sm"
                            onClick={() => setOneOffDeleteTarget(item)}
                            disabled={oneOffSaving}
                          >
                            Удалить
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </Card>
        </div>
      ) : null}

      <ConfirmDialog
        open={oneOffDeleteTarget !== null}
        onClose={() => setOneOffDeleteTarget(null)}
        onConfirm={deleteOneOff}
        title="Удалить разовый пост?"
        tone="danger"
        confirmLabel="Удалить"
        body={
          <p>
            «{oneOffDeleteTarget?.topic}» на {oneOffDeleteTarget?.runDate}{' '}
            {oneOffDeleteTarget?.timeLocal} будет удалён из расписания. Опубликованный или
            выполняющийся пост удалить нельзя; неудачную попытку можно отменить.
          </p>
        }
      />

      <Dialog open={previewOpen} onClose={() => setPreviewOpen(false)} title="Как увидит модель" footer={<Button onClick={() => setPreviewOpen(false)}>Закрыть</Button>}>
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md border border-line bg-surface-2 p-3 font-mono text-xs leading-relaxed text-ink">
          {currentPrompt?.effectivePrompt ?? ''}
        </pre>
        <p className="mt-2 text-xs text-dim">
          Это сохранённый/встроенный текст. При генерации код добавит канал, профиль, контекст и неизменяемые JSON-правила.
        </p>
      </Dialog>

      <ConfirmDialog
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        onConfirm={resetPrompt}
        title="Сбросить промпт?"
        tone="danger"
        confirmLabel="Сбросить"
        body={<p>Кастомный текст агента «{currentPrompt?.label}» будет удалён. Вернётся встроенное поведение (для автора — системный промпт/пресет).</p>}
      />

      {/* publishNow: реальная отправка в TG — подтверждение интента до POST
          (текста поста ещё нет, его напишет агент; превью = тема/канал/warn). */}
      <ConfirmDialog
        open={publishConfirmOpen}
        onClose={() => setPublishConfirmOpen(false)}
        onConfirm={async () => {
          const ok = await createPost();
          if (!ok) {
            // Полный сбой: postError за оверлеем диалога невидим — причина
            // уходит тостом (канон: toast при сбое в archive-диалоге), бросок
            // держит диалог открытым (контракт ConfirmDialog).
            toast('err', createFailRef.current ?? 'Не удалось создать пост');
            throw new Error('create post failed');
          }
        }}
        title="Создать пост и опубликовать в Telegram?"
        confirmLabel="Создать и опубликовать"
        body={
          <div className="space-y-3">
            <p>
              Агент напишет {variants === 1 ? 'единственный вариант' : `${variants} варианта`} по теме
              «{topic.trim()}» и сразу опубликует первый в Telegram-канал блога «{blog.name}».
            </p>
            <p className="flex items-center gap-2">
              Канал: <Badge tone="accent">{blog.tgChatId ?? 'общий канал'}</Badge>
            </p>
            <p className="rounded-md border border-warn/40 bg-warn/10 p-2 text-xs text-warn">
              Реальная отправка — сообщение уйдёт подписчикам канала.
            </p>
          </div>
        }
      />

      <ConfirmDialog
        open={archiveOpen}
        onClose={() => setArchiveOpen(false)}
        onConfirm={() => setArchived(blog.status !== 'archived')}
        title={blog.status === 'archived' ? 'Вернуть блог?' : 'Архивировать блог?'}
        tone={blog.status === 'archived' ? 'primary' : 'danger'}
        confirmLabel={blog.status === 'archived' ? 'Вернуть' : 'Архивировать'}
        body={<p>{blog.status === 'archived' ? 'Блог снова станет доступен для генерации.' : 'Данные сохранятся; автогенерация и расписание остановятся.'}</p>}
      />

      <ScheduleTaskDialog
        open={taskDialogOpen}
        task={editingTask}
        slug={slug}
        onClose={() => setTaskDialogOpen(false)}
        onSaved={onTaskSaved}
      />

      <ConfirmDialog
        open={runTask !== null}
        onClose={() => setRunTask(null)}
        onConfirm={runTaskNow}
        title="Выполнить задачу сейчас?"
        confirmLabel="Выполнить"
        body={
          <>
            <p>Задача «{runTask?.title}» выполнится вне расписания: создастся черновик поста, без публикации в канал.</p>
            {taskError ? <p className="mt-2 text-xs text-err">{taskError}</p> : null}
          </>
        }
      />

      <ConfirmDialog
        open={deleteTask !== null}
        onClose={() => setDeleteTask(null)}
        onConfirm={deleteTaskNow}
        title="Удалить задачу?"
        tone="danger"
        confirmLabel="Удалить"
        body={
          <>
            <p>Задача «{deleteTask?.title}» будет удалена из расписания. История запусков и созданные посты сохранятся.</p>
            {taskError ? <p className="mt-2 text-xs text-err">{taskError}</p> : null}
          </>
        }
      />

      <Dialog
        open={pendingTab !== null}
        onClose={() => setPendingTab(null)}
        title="Есть несохранённые изменения"
        footer={
          <>
            <Button onClick={() => setPendingTab(null)}>Остаться</Button>
            <Button variant="danger" onClick={discardAndContinue}>Отменить правки и продолжить</Button>
          </>
        }
      >
        <p>Если уйти сейчас, правки в текущем разделе будут потеряны.</p>
      </Dialog>
    </div>
  );
}

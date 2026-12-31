// تهيئة متغيرات Node القياسية (Buffer, setImmediate, process) لبيئة Deno في Supabase Edge Functions.
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { clearImmediate, setImmediate } from 'node:timers';

const g = globalThis as Record<string, unknown>;
g.Buffer ??= Buffer;
g.process ??= process;
g.setImmediate ??= setImmediate;
g.clearImmediate ??= clearImmediate;

/** The few words of this page's own, in the languages the library speaks. The library brings the rest. */
import type { Locale } from '../../../packages/shell/src/lib/i18n.ts';

const EN = {
  starting: 'Starting Open Artifacts…',
  startingNote: 'It runs on this computer and keeps your artifacts here.',
  notStarted: 'Open Artifacts did not start',
  noReason: 'Orca gave no reason. Its log for this plugin may say more.',
  retry: 'Try again',
  stopped: 'Open Artifacts is not running',
  stoppedNote: 'Your artifacts are still on this computer. Start it to see them.',
  start: 'Start Open Artifacts',
  notOpened: 'Could not open it: {error}',
  behind: 'It is open in Orca’s browser, in its workspace.',
};
export type OrcaWord = keyof typeof EN;

const ZH: Record<OrcaWord, string> = {
  starting: '正在启动 Open Artifacts…',
  startingNote: '它在这台电脑上运行，作品也保存在这里。',
  notStarted: 'Open Artifacts 没有启动成功',
  noReason: 'Orca 没有说明原因，可以看看这个插件在 Orca 里的日志。',
  retry: '重试',
  stopped: 'Open Artifacts 没有在运行',
  stoppedNote: '你的作品还在这台电脑上，启动后就能看到。',
  start: '启动 Open Artifacts',
  notOpened: '打不开：{error}',
  behind: '已在 Orca 的浏览器里打开，在它所属的工作区中。',
};

const PT_BR: Record<OrcaWord, string> = {
  starting: 'Iniciando o Open Artifacts…',
  startingNote: 'Ele roda neste computador e guarda seus artefatos aqui.',
  notStarted: 'O Open Artifacts não iniciou',
  noReason: 'O Orca não informou o motivo. O registro deste plugin no Orca pode dizer mais.',
  retry: 'Tentar de novo',
  stopped: 'O Open Artifacts não está em execução',
  stoppedNote: 'Seus artefatos continuam neste computador. Inicie-o para vê-los.',
  start: 'Iniciar o Open Artifacts',
  notOpened: 'Não foi possível abrir: {error}',
  behind: 'Está aberto no navegador do Orca, no workspace dele.',
};

const KO: Record<OrcaWord, string> = {
  starting: 'Open Artifacts를 시작하는 중…',
  startingNote: '이 컴퓨터에서 실행되며 아티팩트도 여기에 저장됩니다.',
  notStarted: 'Open Artifacts를 시작하지 못했습니다',
  noReason: 'Orca가 이유를 알려 주지 않았습니다. Orca의 이 플러그인 로그를 확인해 보세요.',
  retry: '다시 시도',
  stopped: 'Open Artifacts가 실행 중이 아닙니다',
  stoppedNote: '아티팩트는 이 컴퓨터에 그대로 있습니다. 시작하면 볼 수 있습니다.',
  start: 'Open Artifacts 시작',
  notOpened: '열 수 없습니다: {error}',
  behind: 'Orca 브라우저의 해당 작업 공간에 열려 있습니다.',
};

const WORDS: Record<Locale, Record<OrcaWord, string>> = { en: EN, 'zh-CN': ZH, 'pt-BR': PT_BR, ko: KO };

export const orcaWords = (locale: Locale, key: OrcaWord, params: Record<string, string> = {}): string =>
  (WORDS[locale] ?? EN)[key].replace(/\{(\w+)\}/g, (whole, name: string) => params[name] ?? whole);

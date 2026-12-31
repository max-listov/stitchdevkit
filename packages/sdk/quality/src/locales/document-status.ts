import type { DocumentStatusNames } from '../document-status-schema.ts';

/** What a person reads instead of the words of a header, in the languages of the ready vocabularies. */
export const DOCUMENT_STATUS_NAMES: Readonly<
  Record<'en' | 'ru' | 'zh', DocumentStatusNames>
> = {
  en: {
    types: { research: 'Research', decision: 'Decision', architecture: 'Architecture' },
    research: {
      waiting: 'Waits for a decision',
      completed: 'Answered',
      outdated: 'Outdated',
    },
    decision: {
      accepted: 'In force',
      superseded: 'Replaced',
      outdated: 'No longer in force',
    },
    architecture: { active: 'Current', outdated: 'Outdated' },
  },
  ru: {
    types: { research: 'Исследование', decision: 'Решение', architecture: 'Архитектура' },
    research: {
      waiting: 'Ждёт решения',
      completed: 'Ответ получен',
      outdated: 'Устарело',
    },
    decision: {
      accepted: 'Действует',
      superseded: 'Заменено',
      outdated: 'Больше не действует',
    },
    architecture: { active: 'Актуально', outdated: 'Устарело' },
  },
  zh: {
    types: { research: '研究', decision: '决定', architecture: '架构' },
    research: { waiting: '等待决定', completed: '已有答案', outdated: '已过时' },
    decision: { accepted: '有效', superseded: '已被取代', outdated: '不再有效' },
    architecture: { active: '现行', outdated: '已过时' },
  },
};

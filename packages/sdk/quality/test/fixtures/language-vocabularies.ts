import type { VocabularyWords } from '../../src/document-vocabulary.ts';

/** Vocabularies of languages DevKit does not ship, declared the way a project declares its own. */

/** Chinese: the full-width colon is how a label is typed. */
export const zh: VocabularyWords = {
  origin: '来源',
  why: '为什么',
  result: '结果',
  plan: '计划',
  acceptance: '验收',
  done: '完成',
  verified: '验证',
  otherwise: '否则',
  rollout: '发布',
  moved: '已转移',
  rejected: '已拒绝',
  slice: '切片',
  audit: '审计',
  epochSummary: '纪元总结',
  epochReleases: '纪元发布',
  placeholders: ['好', '待定', '见上'],
};

/** Kazakh: ә ғ қ ң ө ұ ү һ і. */
export const kk: VocabularyWords = {
  origin: 'Бастауы',
  why: 'Мақсаты',
  result: 'Нәтиже',
  plan: 'Жоспар',
  acceptance: 'Қабылдау',
  done: 'Орындалды',
  verified: 'Тексерілді',
  otherwise: 'Өзгеше',
  rollout: 'Шығарылым',
  moved: 'Ауыстырылды',
  rejected: 'Қабылданбады',
  slice: 'Кесінді',
  audit: 'Тексеру',
  epochSummary: 'Дәуір қорытындысы',
  epochReleases: 'Дәуір шығарылымдары',
  placeholders: ['жақсы', 'дайын'],
};

/** Tajik: ӣ ӯ ҳ ҷ, with қ and ғ. */
export const tg: VocabularyWords = {
  origin: 'Пайдоиш',
  why: 'Чаро',
  result: 'Натиҷа',
  plan: 'Нақшаи корӣ',
  acceptance: 'Қабул',
  done: 'Иҷро шуд',
  verified: 'Санҷида шуд',
  otherwise: 'Тарзи дигар',
  rollout: 'Паҳнкунӣ',
  moved: 'Интиқол ёфт',
  rejected: 'Рад шуд',
  slice: 'Бурриш',
  audit: 'Санҷиш',
  epochSummary: 'Ҷамъбасти давра',
  epochReleases: 'Нашрҳои давра',
  placeholders: ['хуб', 'тайёр'],
};

/** The spelling a writer uses for a key of a declared vocabulary. */
export function written(words: VocabularyWords, key: keyof VocabularyWords): string {
  const value = words[key];
  return typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : '';
}

/** A whole task in one language; the moved line and a field label are typed in decomposed form. */

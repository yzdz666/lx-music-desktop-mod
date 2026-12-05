/**
 * 逐字歌词工具（桌面版）
 *
 * 手机版有一套完整的 wordLyric.ts（解析 / 匹配 / 分段），桌面版的逐字渲染
 * 走的是另一条链路（LinePlayer 出行 + FontPlayer 按 <a,b> 分字做 CSS 动画），
 * 所以这里只补桌面版真正缺的三件事：
 *
 * 1. hasWordTags / stripWordTags：识别并剥离逐字标签；
 * 2. lineTimes：取出「清洗后正文」每一行的开始时间；
 * 3. filterWordLyric：按正文行时间裁剪逐字稿。
 *
 * 第 3 条是这次修复的核心。桌面版以前直接把 musicInfo.lxlrc 交给 LinePlayer，
 * 只做了 sanitizeLyricText —— 而逐字稿的行长这样：
 *   `<0,167>录<167,167>制<334,167>：<501,167>Soulboy`
 * 冒号被标签包围，「短字段名：短内容」的形状判断失效，制作名单 15 行全部漏网，
 * 桌面上会逐句滚出来（实测 64 行，正确应为 49 行）。
 */

const TIME_TAG = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/
// 逐字标签：洛雪 <开始,持续> / A2 <mm:ss.xx> / A2 带时长 <mm:ss.xx,持续>
const WORD_TAG_SRC = '<\\d{1,7}(?::\\d{1,2}(?:[.:]\\d{1,3})?)?(?:,\\d+(?:\\.\\d+)?)?>'
const WORD_TAG_G = new RegExp(WORD_TAG_SRC, 'g')
const WORD_TAG_TEST = new RegExp(WORD_TAG_SRC)
// 只认洛雪格式为「可逐字动画」：FontPlayer 的分字正则只支持 <a,b>
const LX_WORD_TAG_TEST = /<\d{1,7},\d+(?:\.\d+)?>/

export const WORD_TAG_GLOBAL_RXP = WORD_TAG_G

/** 文本里是否含逐字标签（任意格式） */
export const hasWordTags = (raw) => !!raw && WORD_TAG_TEST.test(raw)

/** 文本里是否含洛雪格式 <开始,持续> 标签（只有这种能做逐字动画） */
export const hasLxWordTags = (raw) => !!raw && LX_WORD_TAG_TEST.test(raw)

/** 剥离全部逐字标签，得到普通 LRC 文本 */
export const stripWordTags = (raw) => raw ? raw.replace(WORD_TAG_G, '') : ''

const tagToMs = (m) => {
  const min = parseInt(m[1], 10)
  const sec = parseInt(m[2], 10)
  const frac = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) : 0
  return min * 60_000 + sec * 1000 + frac
}

/** 取出 LRC 每一行的开始时间（毫秒，升序） */
export const lineTimes = (lrc) => {
  const times = []
  if (!lrc) return times
  for (const raw of lrc.split(/\r\n|\r|\n/)) {
    const m = TIME_TAG.exec(raw.trim())
    if (m) times.push(tagToMs(m))
  }
  return times.sort((a, b) => a - b)
}

/**
 * 只保留「清洗后的正文里仍然存在」的逐字行。
 *
 * @param {string} raw 逐字稿（含标签）
 * @param {number[]} times 清洗后正文的全部行时间（升序）
 * @param {number} tolerance 两套稿子的时间戳误差容忍（ms）
 */
export const filterWordLyric = (raw, times, tolerance = 300) => {
  if (!raw) return ''
  // 正文一行不剩时逐字稿必须一起清空，否则系统歌词 / 灵动岛会把它当有效内容下发
  if (!times.length) return ''
  const sorted = times.slice().sort((a, b) => a - b)
  const near = (t) => {
    let lo = 0
    let hi = sorted.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const diff = sorted[mid] - t
      if (Math.abs(diff) <= tolerance) return true
      if (diff < 0) lo = mid + 1
      else hi = mid - 1
    }
    return false
  }
  const out = []
  for (const line of raw.split(/\r\n|\r|\n/)) {
    const m = TIME_TAG.exec(line.trim())
    if (!m) continue
    if (!near(tagToMs(m))) continue
    out.push(line)
  }
  // 一行都没配上：多半是两套稿子的时间基准差得太多（不是制作名单的问题），
  // 宁可原样返回，也不能把整首歌的歌词清空
  if (!out.length) return raw
  return out.join('\n')
}

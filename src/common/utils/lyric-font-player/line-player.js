import { getNow, TimeoutTools } from './utils'
import { sanitizeLyricText } from './lyricSanitize'
import { hasWordTags, stripWordTags, filterWordLyric, lineTimes } from './wordLyric'

const timeFieldExp = /^(?:\[[\d:.]+\])+/g
const timeExp = /\d{1,3}(:\d{1,3}){0,2}(?:\.\d{1,3})/g
const msTimeRxp = /\[\d{1,3}(:\d{1,3}){0,2}\.\d{3}]/
const tagRegMap = {
  title: 'ti',
  artist: 'ar',
  album: 'al',
  offset: 'offset',
  by: 'by',
}

const timeoutTools = new TimeoutTools()

const t_rxp_1 = /^0+(\d+)/
const t_rxp_2 = /:0+(\d+)/g
// 注意：这里刻意不再剥离小数位开头的 0。
// 原先的 /\.0+(\d+)/ 会把 [00:00.06] 变成 .6，再按「不足 3 位右补 0」
// 补成 600ms（正确是 60ms）—— 落在 0.01~0.09 秒的歌词会整体推迟最多 900ms，
// 表现为「桌面歌词卡在某句（常见于 词:xx / 曲:xx 这种 0.0x 打轴），
// 等下一句才同步」。小数位统一补到 3 位，同时保证不同精度的行能匹配上。
const formatTimeLabel = (label) => {
  const normalized = label.replace(t_rxp_1, '$1').replace(t_rxp_2, ':$1')
  const dot = normalized.lastIndexOf('.')
  if (dot < 0) return `${normalized}.000`
  let frac = normalized.slice(dot + 1)
  if (frac.length > 3) frac = frac.slice(0, 3)
  while (frac.length < 3) frac += '0'
  return `${normalized.slice(0, dot + 1)}${frac}`
}

const parseExtendedLyric = (lrcLinesMap, extendedLyric) => {
  const extendedLines = extendedLyric.split(/\r\n|\n|\r/)
  for (let i = 0; i < extendedLines.length; i++) {
    const line = extendedLines[i].trim()
    let result = timeFieldExp.exec(line)
    if (result) {
      const timeField = result[0]
      const text = line.replace(timeFieldExp, '').trim()
      // https://github.com/lyswhut/lx-music-desktop/issues/1499
      if (text && text != '//') {
        const times = timeField.match(timeExp)
        if (times == null) continue
        for (let time of times) {
          const timeStr = formatTimeLabel(time)
          const targetLine = lrcLinesMap[timeStr]
          // 译文与正文相同（翻译文件常直接复制原文）、或同一句已挂过时不再追加，
          // 否则桌面歌词 extendedLyrics.join('\n') 会把一句歌词显示成两行
          if (targetLine && targetLine.text !== text && !targetLine.extendedLyrics.includes(text)) targetLine.extendedLyrics.push(text)
        }
      }
    }
  }
}

export default class LinePlayer {
  constructor({ offset = 0, rate = 1, onPlay = function() { }, onSetLyric = function() { } } = {}) {
    this.tags = {}
    this.lines = null
    this.onPlay = onPlay
    this.onSetLyric = onSetLyric
    this.isPlay = false
    this.curLineNum = 0
    this.maxLine = 0
    this.offset = offset
    this._performanceTime = 0
    this._startTime = 0
    this._rate = rate
  }

  _init() {
    if (this.lyric == null) this.lyric = ''
    if (this.extendedLyrics == null) this.extendedLyrics = []
    this._initTag()
    this._initLines()
    this.onSetLyric(this.lines, this.tags.offset + this.offset)
  }

  _initTag() {
    this.tags = {}
    for (let tag in tagRegMap) {
      const matches = this.lyric.match(new RegExp(`\\[${tagRegMap[tag]}:([^\\]]*)]`, 'i'))
      this.tags[tag] = (matches && matches[1]) || ''
    }
    if (this.tags.offset) {
      let offset = parseInt(this.tags.offset)
      this.tags.offset = Number.isNaN(offset) ? 0 : offset
    } else {
      this.tags.offset = 0
    }
  }

  _initLines() {
    this.lines = []
    const isMsTime = msTimeRxp.test(this.lyric)
    const lines = this.lyric.split(/\r\n|\r|\n/)
    const linesMap = {}
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim()
      let result = timeFieldExp.exec(line)
      if (result) {
        const timeField = result[0]
        const text = line.replace(timeFieldExp, '').trim()
        if (text) {
          const times = timeField.match(timeExp)
          if (times == null) continue
          for (let time of times) {
            const timeStr = formatTimeLabel(time)
            if (linesMap[timeStr]) {
              // 同一时间戳重复打了同一句（[00:12.00][00:12.00]词）时不要当译文重复挂载
              if (linesMap[timeStr].text !== text) linesMap[timeStr].extendedLyrics.push(text)
              continue
            }
            const timeArr = timeStr.split(':')
            if (timeArr.length > 3) continue
            else if (timeArr.length < 3) for (let i = 3 - timeArr.length; i--;) timeArr.unshift('0')
            if (timeArr[2].indexOf('.') > -1) timeArr.splice(2, 1, ...timeArr[2].split('.'))
            const msTime = timeArr[3] || '0'

            linesMap[timeStr] = {
              time: parseInt(timeArr[0]) * 60 * 60 * 1000 + parseInt(timeArr[1]) * 60 * 1000 + parseInt(timeArr[2]) * 1000 + parseInt(isMsTime ? msTime : msTime.padEnd(3, '0')),
              text,
              extendedLyrics: [],
            }
          }
        }
      }
    }

    for (const lrc of this.extendedLyrics) parseExtendedLyric(linesMap, lrc)
    this.lines = Object.values(linesMap)
    this.lines.sort((a, b) => {
      return a.time - b.time
    })
    this.maxLine = this.lines.length - 1
  }

  _currentTime() {
    return (getNow() - this._performanceTime) * this._rate + this._startTime
  }

  _findCurLineNum(curTime, startIndex = 0) {
    if (curTime <= 0) return 0
    const length = this.lines.length
    for (let index = startIndex; index < length; index++) if (curTime <= this.lines[index].time) return index === 0 ? 0 : index - 1
    return length - 1
  }

  _handleMaxLine() {
    const curLine = this.lines[this.curLineNum]
    if (!curLine) return
    this.onPlay(this.curLineNum, curLine.text, this._currentTime())
    this.pause()
  }

  _refresh() {
    this.curLineNum++
    // console.log('curLineNum time', this.lines[this.curLineNum].time)
    if (this.curLineNum >= this.maxLine) return this._handleMaxLine()

    let curLine = this.lines[this.curLineNum]
    // 定时器回调可能在 setLyric('') / 切歌之后才执行，此时行数已经变少
    if (!curLine) return

    const currentTime = this._currentTime()
    const driftTime = currentTime - curLine.time

    if (driftTime >= 0) {
      let nextLine = this.lines[this.curLineNum + 1]
      if (!nextLine) return this._handleMaxLine()
      const delay = (nextLine.time - curLine.time - driftTime) / this._rate

      if (delay > 0) {
        if (this.isPlay) {
          timeoutTools.start(() => {
            if (!this.isPlay) return
            this._refresh()
          }, delay)
        }
        this.onPlay(this.curLineNum, curLine.text, currentTime)
        return
      } else {
        let newCurLineNum = this._findCurLineNum(currentTime, this.curLineNum + 1)
        if (newCurLineNum > this.curLineNum) this.curLineNum = newCurLineNum - 1
        this._refresh()
        return
      }
    } else if (this.curLineNum == 0) {
      let firstLine = this.lines[0]
      const delay = (firstLine.time - currentTime) / this._rate
      if (this.isPlay) {
        timeoutTools.start(() => {
          if (!this.isPlay) return
          this._refresh()
        }, delay)
      }
      this.onPlay(-1, '', currentTime)
      return
    }

    this.curLineNum = this._findCurLineNum(currentTime, this.curLineNum) - 1
    this._refresh()
  }

  play(curTime = 0) {
    // 构造后还没 setLyric 时 lines 是 null，直接 play 会抛
    // TypeError: Cannot read properties of null (reading 'length')（首次播放无歌词歌曲必现）
    if (!this.lines?.length) return
    this.pause()
    this.isPlay = true

    this._performanceTime = getNow() - parseInt(this.tags.offset + this.offset)
    this._startTime = curTime

    this.curLineNum = this._findCurLineNum(this._currentTime()) - 1

    this._refresh()
  }

  pause() {
    if (!this.isPlay) return
    this.isPlay = false
    timeoutTools.clear()
    if (this.curLineNum === this.maxLine) return
    const currentTime = this._currentTime()
    const curLineNum = this._findCurLineNum(currentTime)
    if (this.curLineNum !== curLineNum) {
      const curLine = this.lines[curLineNum]
      if (!curLine) return
      this.curLineNum = curLineNum
      this.onPlay(curLineNum, curLine.text, currentTime)
    }
  }

  setPlaybackRate(rate) {
    this._rate = rate
    if (!this.lines?.length) return
    if (!this.isPlay) return
    this.play(this._currentTime())
  }

  setLyric(lyric, extendedLyrics, meta) {
    // console.log(extendedLyrics)
    if (this.isPlay) this.pause()
    const metaArg = meta ? { title: meta.name, artist: meta.singer } : undefined
    /**
     * 解析前清洗 + 逐字稿按正文行裁剪。
     *
     * 1. 顺序必须是「先剥逐字标签、再清洗」：sanitizeLyricText 认的是纯文本形状
     *    （「短字段名：短内容」）。逐字行长这样：
     *      `<0,167>录<167,167>制<334,167>：<501,167>Soulboy`
     *    冒号被标签包围，形状判断完全失效 —— 实测《特别的人》15 行制作名单
     *    全部漏网（64 行 vs 正确 49 行），桌面歌词会照旧逐句滚出来。
     * 2. 再用清洗后正文的行时间裁掉逐字稿里对应的行，保证两套数据同一批。
     *    只做第 1 步不够：正文删掉的行，逐字稿里还在，FontPlayer 仍会渲染它们。
     */
    this.lyric = hasWordTags(lyric)
      ? filterWordLyric(lyric, lineTimes(sanitizeLyricText(stripWordTags(lyric), metaArg)))
      : sanitizeLyricText(lyric, metaArg)
    this.extendedLyrics = Array.isArray(extendedLyrics)
      ? extendedLyrics.map(text => sanitizeLyricText(text, { dedupe: false }))
      : extendedLyrics
    this._init()
  }

  setDisabledAutoPause(disabledAutoPause) {
    if (disabledAutoPause) {
      timeoutTools.nextTick = (handler) => {
        return setTimeout(handler, 20)
      }
      timeoutTools.cancelNextTick = clearTimeout.bind(global)
    } else {
      timeoutTools.nextTick = window.requestAnimationFrame.bind(window)
      timeoutTools.cancelNextTick = window.cancelAnimationFrame.bind(window)
    }
  }
}

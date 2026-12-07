# frozen_string_literal: true

require_relative 'fit_engine'

module Dubline
  # 演示项目种子数据：一场站台告别戏，8 个口型窗口 × 4 个语言版本。
  # 数据刻意覆盖工具要解决的全部典型冲突，且数值与 FitEngine 的判定口径对齐。
  module Seed
    module_function

    def wave_peaks(seed, bins = 56)
      rng = Random.new(seed * 7919 + 17)
      peaks = []
      bins.times do |i|
        # 模拟语音能量包络：若干 burst + 随机起伏
        burst = 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(i * 0.55 + seed))
        v = 0.06 + rng.rand**1.4 * 0.82 * burst
        peaks << [[v, 0.03].max, 1.0].min.round(3)
      end
      peaks
    end

    def tr(text, candidates = [], decision = nil, override = nil, risk_accepted = false)
      h = { 'text' => text, 'candidates' => candidates }
      h['decision'] = decision if decision
      h['timeline_override'] = override if override
      h['risk_accepted'] = true if risk_accepted
      h
    end

    def cand(id, label, text, note = '', applied = false)
      c = { 'id' => id, 'label' => label, 'text' => text, 'note' => note }
      c['applied'] = true if applied
      c
    end

    def decision(id, at, cue_id, lang, choice, director, note, extra = {})
      { 'id' => id, 'at' => at, 'cue_id' => cue_id, 'lang' => lang,
        'choice' => choice, 'director' => director, 'note' => note }.merge(extra)
    end

    def take(id, cue_id, lang, actor, label, at, dur, lufs, peak, rms, pace, active, seed, note = nil)
      t = {
        'id' => id, 'cue_id' => cue_id, 'lang' => lang, 'actor' => actor,
        'label' => label, 'recorded_at' => at, 'duration_ms' => dur,
        'peak_db' => peak, 'rms_db' => rms, 'lufs' => lufs,
        'pace_units_per_s' => pace, 'peaks' => wave_peaks(seed),
        'source' => 'studio', 'active' => active
      }
      t['note'] = note if note
      t
    end

    def build
      languages = [
        {
          'code' => 'zh-CN', 'name' => '普通话', 'native' => '普通话（中国大陆）',
          'counter' => 'han', 'unit' => '汉字', 'rate' => 4.6, 'max_rate' => 6.0,
          'lip_tolerance_ms' => 130, 'breath_min_ms' => 160, 'rtl' => false,
          'stress' => '声调语言：重音落在字调与句读；m/b/p 等闭口音需对齐合嘴点，关键口型误差容忍 ±130ms',
          'pauses' => { '，' => 160, '。' => 300, '！' => 260, '？' => 260, '；' => 220, '、' => 110, '：' => 180, '…' => 300 }
        },
        {
          'code' => 'ja-JP', 'name' => '日本語', 'native' => '日本語',
          'counter' => 'mora', 'unit' => 'モーラ（拍）', 'rate' => 7.2, 'max_rate' => 9.0,
          'lip_tolerance_ms' => 90, 'breath_min_ms' => 140, 'rtl' => false,
          'stress' => '高低重音（ピッチアクセント）落点严格，假名等拍；重音错位最容易被片方看出，口型容忍最小 ±90ms',
          'pauses' => { '、' => 120, '。' => 280, '！' => 240, '？' => 240, '；' => 200 }
        },
        {
          'code' => 'es-ES', 'name' => 'Español', 'native' => 'Español (España)',
          'counter' => 'syllable', 'unit' => 'sílabas（音节）', 'rate' => 5.4, 'max_rate' => 6.8,
          'lip_tolerance_ms' => 170, 'breath_min_ms' => 180, 'rtl' => false,
          'stress' => '音节计时语言，重音随单词重音移动；元音口型饱满但容错较宽 ±170ms',
          'pauses' => { ',' => 170, '.' => 300, '!' => 250, '?' => 250, ';' => 220 }
        },
        {
          'code' => 'ar-SA', 'name' => 'العربية', 'native' => 'العربية',
          'counter' => 'letters', 'unit' => 'حروف（字母）', 'rate' => 12.5, 'max_rate' => 15.5,
          'lip_tolerance_ms' => 200, 'breath_min_ms' => 200, 'rtl' => true,
          'stress' => '辅音强调与长元音占时明显，RTL 排版；口型幅度大、整体误差容忍最宽 ±200ms',
          'pauses' => { ',' => 180, '.' => 320, '!' => 280, '?' => 280, '؛' => 240, '،' => 180 }
        }
      ]

      music_regions = [
        {
          'id' => 'M1', 'start_ms' => 9000, 'end_ms' => 24000, 'kind' => 'press_mix',
          'label' => '压混段 A · 弦乐 + 雨声铺底', 'intensity' => 0.82, 'cap_factor' => 0.85,
          'locked_beats_ms' => [12000, 14600, 19000, 22800],
          'note' => '音乐铺满且重拍锁定剪辑/口型点；为保台词清晰度语速上限下调 15%，挪时间轴容易撞重拍'
        },
        {
          'id' => 'M2', 'start_ms' => 27000, 'end_ms' => 35600, 'kind' => 'soft_bed',
          'label' => '压混段 B · 钢琴轻音乐', 'intensity' => 0.45, 'cap_factor' => 0.95,
          'locked_beats_ms' => [28000, 31600],
          'note' => '音乐较弱，对白空间相对充足；仍有两个音乐重拍与 cue 起点重合'
        }
      ]

      d01 = decision('D01', '2026-11-21T10:12:00+08:00', 'C03', 'zh-CN', 'compress', '沈砚',
                     'C03 整句落在压混段 A，原译 13 字极限塞入仍超时；采用压缩稿 c2，保住“一起走/来得及”两个信息点。',
                     { 'candidate_id' => 'c2' })
      d02 = decision('D02', '2026-11-22T15:40:00+08:00', 'C04', 'zh-CN', 'compress', '沈砚',
                     'C04 原译自然语速已超窗口，删去“的/你会”等虚词改为 8 字稿；已安排林岚补录，衔接待检。',
                     { 'candidate_id' => 'c2' })
      d03 = decision('D03', '2026-11-25T11:05:00+08:00', 'C02', 'ja-JP', 'force', '沈砚',
                     '日语重音落点严格但 c1 方案会损失“转折”语气；导演批准按现稿加速约 8% 强塞，由配音演员用节拍微调对齐 ±90ms 容忍带。',
                     { 'note_risk' => '加速后停顿间隙低于理想换气量，需演员在棚内用换气补偿' })
      d04 = decision('D04', '2026-11-26T16:20:00+08:00', 'C04', 'es-ES', 'timeline', '沈砚',
                     '西语译文信息完整、压缩会丢“直到雨停”的时间条件；西语轨单独调整时间轴：起点前移 300ms、终点后延 1000ms，校验未撞邻句安全间隙与 M1 重拍。',
                     { 'timeline' => { 'delta_start_ms' => -300, 'delta_end_ms' => 1000 } })
      d05 = decision('D05', '2026-11-28T09:50:00+08:00', 'C08', 'es-ES', 'compress', '沈砚',
                     '西语长句在钢琴段余量不足，采用 c2 精简稿（保留“每周/下雪/回家”）。',
                     { 'candidate_id' => 'c2' })
      d06 = decision('D06', '2026-12-02T14:30:00+08:00', 'C06', 'ja-JP', 'compress', '沈砚',
                     '日语长句在压混段 A 边缘超时，采用 c2 短句，命令语气反而更贴合 ELIAS 的情绪。',
                     { 'candidate_id' => 'c2' })

      cues = [
        {
          'id' => 'C01', 'index' => 1, 'scene' => 'S07 站台告别', 'speaker' => 'ELIAS',
          'source_text' => "The train won't wait for anyone.",
          'mouth_start_ms' => 4000, 'mouth_end_ms' => 6200,
          'flaps' => [{ 't_ms' => 4080, 'viseme' => 'open' }, { 't_ms' => 6120, 'viseme' => 'close' }],
          'breath_anchors_ms' => [],
          'translations' => {
            'zh-CN' => tr('火车不会等任何人。', [
              cand('c1', '书面稿', '列车不会等任何人。', '“列车”更书面，字数相同'),
              cand('c2', '压缩稿', '火车可不等人。', '6 字，口语化且余量充足')
            ]),
            'ja-JP' => tr('列車は誰も待たない。', [
              cand('c1', '口语稿', '電車は誰も待たない。', '電車更贴近日常'),
              cand('c2', '强调稿', '列車は待ってくれない。', '带“不为谁等待”的语气')
            ]),
            'es-ES' => tr('El tren no espera a nadie.', [
              cand('c1', '口语稿', 'Nadie espera al tren.', '语序调换，更短')
            ]),
            'ar-SA' => tr('القطار لا ينتظر أحد.', [
              cand('c1', '等效稿', 'لن ينتظر القطار أحد.', '将来时表达，长度相当')
            ])
          }
        },
        {
          'id' => 'C02', 'index' => 2, 'scene' => 'S07 站台告别', 'speaker' => 'MIRA',
          'source_text' => 'I know. But I have to catch it tonight.',
          'mouth_start_ms' => 7000, 'mouth_end_ms' => 9600,
          'flaps' => [{ 't_ms' => 7060, 'viseme' => 'open' }, { 't_ms' => 9540, 'viseme' => 'close' }],
          'breath_anchors_ms' => [8250],
          'translations' => {
            'zh-CN' => tr('我知道，可是我今晚必须赶上这趟车。', [
              cand('c1', '压缩稿 A（保转折）', '我知道，可我今晚得走。', '9 字，删“是/必须赶上这趟车”，保留决心'),
              cand('c2', '压缩稿 B', '我知道，今晚必须上车。', '9 字，动作明确'),
              cand('c3', '极限稿', '知道，今晚我必须走。', '8 字，牺牲主语，适合语速紧张时')
            ]),
            'ja-JP' => tr('知ってる。でも今夜乗らなきゃ。', [
              cand('c1', '压缩稿', '知ってる。でも今夜乗る。', '14 拍，自然语速即可容纳'),
              cand('c2', '变体', 'わかってる。今夜乗らなきゃ。', '15 拍，仍需轻微加速')
            ], d03, nil, true),
            'es-ES' => tr('Lo sé. Pero tengo que tomar este tren esta noche.', [
              cand('c1', '压缩稿 A', 'Lo sé. Debo tomarlo esta noche.', '11 音节，仍需轻微加速'),
              cand('c2', '压缩稿 B', 'Lo sé. Tengo que tomar este tren.', '10 音节，余量小于西语口型容忍带'),
              cand('c3', '极限稿', 'Debo tomar el tren esta noche.', '10 音节且只有一个句读，可自然容纳；损失“我知道”让步')
            ]),
            'ar-SA' => tr('أعرف. لكن علي ركوب القطار الليلة.', [
              cand('c1', '压缩稿', 'أعرف، لكن يجب أن أركب الليلة.', '22 字母，合并停顿，余量充足')
            ])
          }
        },
        {
          'id' => 'C03', 'index' => 3, 'scene' => 'S07 站台告别', 'speaker' => 'ELIAS',
          'source_text' => "Then come with me. There's still time.",
          'mouth_start_ms' => 10800, 'mouth_end_ms' => 13400,
          'flaps' => [{ 't_ms' => 10860, 'viseme' => 'open' }, { 't_ms' => 13340, 'viseme' => 'close' }],
          'breath_anchors_ms' => [12050],
          'translations' => {
            'zh-CN' => tr('跟我走，还来得及。', [
              cand('c1', '原译（超时，已弃用）', '那你跟我一起走，现在还来得及。', '13 字，压混段极限塞入仍超时'),
              cand('c2', '导演定稿（压缩）', '跟我走，还来得及。', '7 字，两个信息点完整，余量充足', true)
            ], d01),
            'ja-JP' => tr('一緒に来い。まだ間に合う。', [
              cand('c1', '压缩稿', '来い。まだ間に合う。', '11 拍，命令语气更强')
            ]),
            'es-ES' => tr('Ven conmigo. Aún hay tiempo.', [
              cand('c1', '加长口语稿', 'Vente conmigo, aún hay tiempo.', '9 音节，仍可容纳')
            ]),
            'ar-SA' => tr('تعال معي. لا يزال هناك وقت.', [])
          }
        },
        {
          'id' => 'C04', 'index' => 4, 'scene' => 'S07 站台告别', 'speaker' => 'MIRA',
          'source_text' => "You said you'd stay until the rain stopped.",
          'mouth_start_ms' => 15000, 'mouth_end_ms' => 17600,
          'flaps' => [{ 't_ms' => 15080, 'viseme' => 'open' }, { 't_ms' => 17520, 'viseme' => 'close' }],
          'breath_anchors_ms' => [16200],
          'translations' => {
            'zh-CN' => tr('你说过会等到雨停。', [
              cand('c1', '原译（旧录音）', '你说过，你会等到雨停的。', '10 字，自然语速微超时，T-C04-ZH-1 为该稿录音'),
              cand('c2', '导演定稿（压缩）', '你说过会等到雨停。', '8 字，已安排林岚补录', true)
            ], d02),
            'ja-JP' => tr('雨が止むまでいるって言ったよね。', [
              cand('c1', '近义稿', '雨が止むまで残ると言ったね。', '17 拍，仍偏紧'),
              cand('c2', '压缩稿', '雨がやむまで待つと言った。', '15 拍（假名替代汉字），可自然容纳')
            ]),
            'es-ES' => tr('Dijiste que te quedarías hasta que parara la lluvia.', [
              cand('c1', '压缩稿 A', 'Te quedarías hasta que dejara de llover.', '13 音节，换用“雨停”近义表达'),
              cand('c2', '压缩稿 B', 'Prometiste quedarte hasta que parara.', '13 音节，用“承诺”替代“你说过”')
            ], d04, { 'delta_start_ms' => -300, 'delta_end_ms' => 1000 }),
            'ar-SA' => tr('قلت أنك ستبقى حتى يتوقف المطر.', [])
          }
        },
        {
          'id' => 'C05', 'index' => 5, 'scene' => 'S07 站台告别', 'speaker' => 'MIRA',
          'source_text' => "The rain won't stop till morning.",
          'mouth_start_ms' => 19000, 'mouth_end_ms' => 21200,
          'flaps' => [{ 't_ms' => 19060, 'viseme' => 'open' }, { 't_ms' => 21140, 'viseme' => 'close' }],
          'breath_anchors_ms' => [],
          'translations' => {
            'zh-CN' => tr('雨要下到早上才会停。', [
              cand('c1', '压缩稿', '雨不到早上不停。', '7 字，语气更执拗'),
              cand('c2', '简化稿', '雨要下到明早。', '6 字，信息略简')
            ]),
            'ja-JP' => tr('雨は朝まで止まらない。', [
              cand('c1', '假名稿', '雨は朝までやまない。', '11 拍，更短')
            ]),
            'es-ES' => tr('La lluvia no parará hasta la mañana.', [
              cand('c1', '压缩稿', 'Lloverá hasta la mañana.', '9 音节，可自然容纳'),
              cand('c2', '仅删主语', 'No parará hasta la mañana.', '10 音节，余量小于 ±170ms 容忍带')
            ]),
            'ar-SA' => tr('لن يتوقف المطر حتى الصباح.', [])
          }
        },
        {
          'id' => 'C06', 'index' => 6, 'scene' => 'S07 站台告别', 'speaker' => 'ELIAS',
          'source_text' => "Listen to me. Whatever happens out there, I'll come back.",
          'mouth_start_ms' => 22800, 'mouth_end_ms' => 26400,
          'flaps' => [{ 't_ms' => 22880, 'viseme' => 'open' }, { 't_ms' => 26320, 'viseme' => 'close' }],
          'breath_anchors_ms' => [23900, 25250],
          'translations' => {
            'zh-CN' => tr('听我说，不管外面发生什么，我一定会回来。', [
              cand('c1', '压缩稿 A', '听着，不管发生什么，我都会回来。', '13 字，删“外面/一定”，余量达标'),
              cand('c2', '压缩稿 B', '听我说，无论如何我都会回来。', '12 字，保留“听我说”')
            ]),
            'ja-JP' => tr('聞け。何があっても、必ず戻る。', [
              cand('c1', '原译（偏长）', '聞いてくれ。外で何があろうと、必ず戻る。', '22 拍，需加速塞入', true)
            ], d06),
            'es-ES' => tr('Escúchame. Pase lo que pase ahí fuera, volveré.', [
              cand('c1', '压缩稿', 'Escúchame. Pase lo que pase, volveré.', '删去 ahí fuera（外面），13 音节可容纳')
            ]),
            'ar-SA' => tr('اسمعني. مهما حدث في الخارج، سأعود.', [])
          }
        },
        {
          'id' => 'C07', 'index' => 7, 'scene' => 'S07 站台告别', 'speaker' => 'MIRA',
          'source_text' => "Promise me you'll write.",
          'mouth_start_ms' => 28000, 'mouth_end_ms' => 30200,
          'flaps' => [{ 't_ms' => 28060, 'viseme' => 'open' }, { 't_ms' => 30140, 'viseme' => 'close' }],
          'breath_anchors_ms' => [29050],
          'translations' => {
            'zh-CN' => tr('答应我，一定要写信。', [
              cand('c1', '压缩稿', '答应我，记得写信。', '7 字，自然余量充足')
            ]),
            'ja-JP' => tr('手紙を書くと約束して。', [
              cand('c1', '压缩稿', '必ず手紙を書いて。', '12 拍，命令形更贴合请求语气')
            ]),
            'es-ES' => tr('Prométeme que escribirás.', []),
            'ar-SA' => tr('عدني أنك ستكتب لي.', [])
          }
        },
        {
          'id' => 'C08', 'index' => 8, 'scene' => 'S07 站台告别', 'speaker' => 'MIRA',
          'source_text' => 'Every week. And when the snow melts, I’ll be home.',
          'mouth_start_ms' => 31600, 'mouth_end_ms' => 35200,
          'flaps' => [{ 't_ms' => 31680, 'viseme' => 'open' }, { 't_ms' => 35120, 'viseme' => 'close' }],
          'breath_anchors_ms' => [32900, 34100],
          'translations' => {
            'zh-CN' => tr('每周都写。等雪化了，我就到家了。', [
              cand('c1', '压缩稿', '每周一封，雪化时我就回家。', '11 字，两个句读，余量充足')
            ]),
            'ja-JP' => tr('毎週書く。雪が溶けたら、家にいる。', []),
            'es-ES' => tr('Cada semana. Cuando nieve, vuelvo a casa.', [
              cand('c1', '原译（偏长）', 'Cada semana. Y cuando nieve, estaré en casa.', '16 音节，需加速', true),
              cand('c2', '导演定稿（压缩）', 'Cada semana. Cuando nieve, vuelvo a casa.', '14 音节，余量达标', true)
            ], d05),
            'ar-SA' => tr('كل أسبوع. وحين يذوب الثلج، سأكون في البيت.', [])
          }
        }
      ]

      takes = [
        take('T-C01-ZH-1', 'C01', 'zh-CN', '周野', '首录', '2026-11-18T20:02:00+08:00', 2050, -16.2, -3.1, -24.6, 3.90, true, 101),
        take('T-C02-ZH-1', 'C02', 'zh-CN', '林岚', '首录', '2026-11-18T20:31:00+08:00', 2980, -16.1, -3.6, -25.0, 4.03, true, 102),
        take('T-C03-ZH-1', 'C03', 'zh-CN', '周野', '压缩稿补录', '2026-11-21T11:02:00+08:00', 2350, -16.3, -3.4, -24.9, 3.83, true, 103),
        take('T-C04-ZH-1', 'C04', 'zh-CN', '林岚', '首录（旧译文）', '2026-11-19T21:10:00+08:00', 2520, -16.1, -3.8, -25.2, 3.97, true, 104,
             '旧 10 字译文录音；导演已改 8 字稿，等待补录替换'),
        take('T-C04-ZH-2', 'C04', 'zh-CN', '林岚', '压缩稿补录第 1 条', '2026-12-06T21:14:00+08:00', 1560, -18.6, -5.9, -27.6, 5.13, false, 105,
             '赶时间录制：音量偏低约 2.5 LU、语速快约 27%，与 C03/C05 已录句衔接检测不通过'),
        take('T-C05-ZH-1', 'C05', 'zh-CN', '林岚', '首录', '2026-11-19T21:40:00+08:00', 2120, -15.9, -3.0, -24.4, 4.25, true, 106),
        take('T-C06-ZH-1', 'C06', 'zh-CN', '周野', '首录', '2026-11-20T19:55:00+08:00', 4180, -16.0, -3.3, -24.7, 4.07, true, 107),
        take('T-C07-ZH-1', 'C07', 'zh-CN', '林岚', '首录', '2026-11-20T20:22:00+08:00', 2190, -16.4, -3.9, -25.3, 3.65, true, 108),
        take('T-C08-ZH-1', 'C08', 'zh-CN', '林岚', '首录', '2026-11-20T20:47:00+08:00', 3560, -16.1, -3.5, -24.8, 3.65, true, 109),

        take('T-C01-ES-1', 'C01', 'es-ES', 'Diego Marín', '首录', '2026-11-22T18:05:00+08:00', 1980, -16.0, -3.2, -24.5, 4.55, true, 201),
        take('T-C02-ES-1', 'C02', 'es-ES', 'Lucía Fernández', '首录', '2026-11-22T18:30:00+08:00', 3520, -16.2, -3.6, -25.0, 4.55, true, 202),
        take('T-C03-ES-1', 'C03', 'es-ES', 'Diego Marín', '首录', '2026-11-22T19:02:00+08:00', 1780, -16.1, -3.3, -24.7, 4.49, true, 203),
        take('T-C04-ES-1', 'C04', 'es-ES', 'Lucía Fernández', '时间轴调整后首录', '2026-11-27T19:20:00+08:00', 3820, -16.2, -3.7, -25.1, 4.71, true, 204),
        take('T-C05-ES-1', 'C05', 'es-ES', 'Lucía Fernández', '首录', '2026-11-27T19:48:00+08:00', 2680, -17.9, -5.2, -26.8, 4.85, true, 205,
             '本条整体偏轻约 1.8 LU，与 C04/C06 衔接存在可闻落差，建议补录或统一增益'),
        take('T-C06-ES-1', 'C06', 'es-ES', 'Diego Marín', '首录', '2026-11-28T10:15:00+08:00', 3860, -16.0, -3.4, -24.8, 4.40, true, 206),
        take('T-C07-ES-1', 'C07', 'es-ES', 'Lucía Fernández', '首录', '2026-11-28T10:40:00+08:00', 1980, -16.1, -3.3, -24.7, 4.55, true, 207),
        take('T-C08-ES-1', 'C08', 'es-ES', 'Lucía Fernández', '压缩稿补录', '2026-11-28T11:05:00+08:00', 3050, -16.1, -3.5, -24.9, 4.59, true, 208),

        take('T-C01-JA-1', 'C01', 'ja-JP', '佐藤健一', '初収録', '2026-11-23T15:10:00+08:00', 2050, -16.1, -3.2, -24.6, 6.34, true, 301),
        take('T-C02-JA-1', 'C02', 'ja-JP', '田中綾', '強めスピード収録', '2026-11-25T11:20:00+08:00', 2890, -16.0, -3.5, -24.9, 5.88, true, 302),
        take('T-C03-JA-1', 'C03', 'ja-JP', '佐藤健一', '初収録', '2026-11-23T15:40:00+08:00', 2760, -16.2, -3.4, -24.8, 5.80, true, 303),
        take('T-C04-JA-1', 'C04', 'ja-JP', '田中綾', '初収録', '2026-11-24T16:05:00+08:00', 2980, -15.8, -3.1, -24.3, 6.04, true, 304),

        take('T-C01-AR-1', 'C01', 'ar-SA', 'كريم حداد', 'التسجيل الأول', '2026-11-24T20:00:00+08:00', 1620, -16.0, -3.0, -24.4, 9.88, true, 401),
        take('T-C02-AR-1', 'C02', 'ar-SA', 'ليلى حسن', 'التسجيل الأول', '2026-11-24T20:26:00+08:00', 2680, -16.3, -3.6, -25.1, 9.70, true, 402)
      ]

      activity = [
        { 'at' => '2026-11-15T09:00:00+08:00', 'type' => 'project', 'message' => '项目《北境列车 · 站台告别》S07 建项，导入片方口型窗口与 2 个压混音乐区段' },
        { 'at' => '2026-11-17T14:00:00+08:00', 'type' => 'translation', 'message' => '中/日/西/阿四个语言版本初译完成，共 32 条台词' },
        { 'at' => '2026-11-18T20:02:00+08:00', 'type' => 'recording', 'message' => '普通话轨开始首录，周野 / 林岚 进棚' },
        { 'at' => '2026-11-21T10:12:00+08:00', 'type' => 'decision', 'message' => '沈砚 对 C03/zh-CN 作出决策：压缩译文（D01）' },
        { 'at' => '2026-11-22T15:40:00+08:00', 'type' => 'decision', 'message' => '沈砚 对 C04/zh-CN 作出决策：压缩译文并安排补录（D02）' },
        { 'at' => '2026-11-25T11:05:00+08:00', 'type' => 'decision', 'message' => '沈砚 对 C02/ja-JP 作出决策：接受加速强塞风险（D03）' },
        { 'at' => '2026-11-26T16:20:00+08:00', 'type' => 'decision', 'message' => '沈砚 对 C04/es-ES 作出决策：调整西语轨时间轴（D04）' },
        { 'at' => '2026-12-06T21:14:00+08:00', 'type' => 'recording', 'message' => '林岚提交 C04/zh-CN 压缩稿补录第 1 条，衔接检测不通过，待重录' }
      ]

      {
        'schema' => 1,
        'project' => {
          'id' => 'P-BEIJING-S07',
          'title' => '北境列车 · 站台告别',
          'title_en' => 'Northbound — Platform Farewell (S07)',
          'studio' => '声隅译制 · 多语种配音棚',
          'episode' => '第 07 场 / 共 24 场',
          'director' => '沈砚',
          'source_lang' => 'en',
          'source_media' => { 'name' => 'S07_platform_farewell_source.mov', 'duration_ms' => 42_000 },
          'created_at' => '2026-11-15T09:00:00+08:00'
        },
        'languages' => languages,
        'music_regions' => music_regions,
        'cues' => cues,
        'takes' => takes,
        'decisions' => [d01, d02, d03, d04, d05, d06],
        'activity' => activity
      }
    end
  end
end

"""杜甫诗句白名单：id → 已核对原文。

只允许后端从这里取原文，模型只负责给出 id，避免编造或错配引文。
"""

POEMS = [
    {
        "id": "chunye_xiyu",
        "title": "春夜喜雨",
        "author": "杜甫",
        "quote": "随风潜入夜，润物细无声。",
        "angle": "声音与时刻：先听雨如何来，再看他朝花如何重。",
    },
    {
        "id": "maowu_pochu",
        "title": "茅屋为秋风所破歌",
        "author": "杜甫",
        "quote": "床头屋漏无干处，雨脚如麻未断绝。",
        "angle": "用可见之物写处境：从屋漏的雨脚，写到雨里的人。",
    },
    {
        "id": "maowu_guangsha",
        "title": "茅屋为秋风所破歌",
        "author": "杜甫",
        "quote": "安得广厦千万间，大庇天下寒士俱欢颜。",
        "angle": "由己及人：从自己的破屋，想到天下寒士。",
    },
    {
        "id": "chunwang",
        "title": "春望",
        "author": "杜甫",
        "quote": "感时花溅泪，恨别鸟惊心。",
        "angle": "由景及情：花鸟本是春景，却因时局而溅泪惊心。",
    },
    {
        "id": "yueye_huai",
        "title": "月夜忆舍弟",
        "author": "杜甫",
        "quote": "露从今夜白，月是故乡明。",
        "angle": "时刻与思乡：露白月明，把故乡放进同一轮月里。",
    },
    {
        "id": "lvye_shuhuai",
        "title": "旅夜书怀",
        "author": "杜甫",
        "quote": "星垂平野阔，月涌大江流。",
        "angle": "位置与视野：先写近岸孤舟，再推到星月大江。",
    },
    {
        "id": "wangyue",
        "title": "望岳",
        "author": "杜甫",
        "quote": "会当凌绝顶，一览众山小。",
        "angle": "登高与志向：不写山有多高，写站在绝顶会看见什么。",
    },
    {
        "id": "jiangnan_lijiunian",
        "title": "江南逢李龟年",
        "author": "杜甫",
        "quote": "正是江南好风景，落花时节又逢君。",
        "angle": "时刻与相遇：把一生盛衰，收进落花时节的一次重逢。",
    },
    {
        "id": "jiangpan_duobu",
        "title": "江畔独步寻花",
        "author": "杜甫",
        "quote": "留连戏蝶时时舞，自在娇莺恰恰啼。",
        "angle": "声音与欢喜：蝶舞莺啼，都是眼前的动静。",
    },
    {
        "id": "zeng_huaqing",
        "title": "赠花卿",
        "author": "杜甫",
        "quote": "锦城丝管日纷纷，半入江风半入云。",
        "angle": "声音与城市：丝管入江风入云，写成都的声音。",
    },
    {
        "id": "kezhi",
        "title": "客至",
        "author": "杜甫",
        "quote": "花径不曾缘客扫，蓬门今始为君开。",
        "angle": "位置与待客：花径、蓬门，写人如何为客开门。",
    },
    {
        "id": "jueju",
        "title": "绝句",
        "author": "杜甫",
        "quote": "窗含西岭千秋雪，门泊东吴万里船。",
        "angle": "取景与位置：窗含西岭，门泊东吴，用窗框裁出一幅景。",
    },
    {
        "id": "denggao",
        "title": "登高",
        "author": "杜甫",
        "quote": "无边落木萧萧下，不尽长江滚滚来。",
        "angle": "声音与时间：落木萧萧、长江滚滚，把个人放进天地。",
    },
    {
        "id": "shihaoli",
        "title": "石壕吏",
        "author": "杜甫",
        "quote": "暮投石壕村，有吏夜捉人。",
        "angle": "时刻与叙事：暮投、夜捉，用时间推进一件事。",
    },
]

POEMS_BY_ID = {poem["id"]: poem for poem in POEMS}

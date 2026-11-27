// ========================================================================
// NPC 生成器（客户端降级用）
// ========================================================================
// 与服务端 visits/request.ais 的 generateNPC 逻辑保持一致：
// - 基于 memberId 确定性生成（mulberry32）
// - 20 国籍名字池（每国 10 姓 × 10 男名 × 10 女名 = 4000 组合）
// - 作者预设 avatarPreset（12 种固定配色，运行时映射到 aa-avatar selection）
// - 性别、性格、时区确定性生成
// memberId 范围 1001-2000，共 1000 个确定性 NPC
// ========================================================================

import type { Neighbor, Personality } from '../api/types';
import { npcPresetId } from '../avatar/npcLooks';

// ─── 名字池（20 国籍）───
const NAME_POOLS: Record<string, {
    s: string[]; m: string[]; f: string[];
}> = {
    China: { s: ['王','李','张','刘','陈','杨','黄','赵','周','吴'], m: ['伟','强','磊','军','勇','杰','涛','明','超','鹏'], f: ['芳','娜','敏','静','艳','霞','娟','婷','雪','梅'] },
    Japan: { s: ['佐藤','鈴木','高橋','田中','伊藤','渡辺','山本','中村','小林','加藤'], m: ['翔太','蓮','陽翔','樹','悠真','大翔','陽斗','湊','大和','颯太'], f: ['陽菜','凛','結愛','紗枝','美桜','楓','莉子','結衣','咲良','葵'] },
    Korea: { s: ['金','李','朴','崔','郑','姜','赵','尹','张','林'], m: ['민준','서준','도윤','예준','시우','주원','하준','지호','지훈','준서'], f: ['서아','지아','서윤','하윤','서진','지유','수아','하린','아윤','하은'] },
    USA: { s: ['Smith','Johnson','Williams','Brown','Jones','Davis','Miller','Wilson','Moore','Taylor'], m: ['James','John','Robert','Michael','William','David','Joseph','Charles','Thomas','Daniel'], f: ['Mary','Patricia','Jennifer','Linda','Elizabeth','Barbara','Susan','Jessica','Sarah','Karen'] },
    UK: { s: ['Smith','Jones','Williams','Brown','Taylor','Davies','Wilson','Evans','Thomas','Roberts'], m: ['Oliver','George','Harry','Jack','Jacob','Noah','Charlie','Thomas','Oscar','Henry'], f: ['Olivia','Amelia','Isla','Ava','Mia','Isabella','Sophia','Grace','Lily','Freya'] },
    Germany: { s: ['Müller','Schmidt','Schneider','Fischer','Weber','Meyer','Wagner','Becker','Schulz','Hoffmann'], m: ['Lukas','Leon','Felix','Maximilian','Paul','Jonas','Tim','Niklas','Finn','Elias'], f: ['Sophie','Marie','Anna','Lena','Emma','Mia','Hannah','Lina','Mila','Ella'] },
    France: { s: ['Martin','Bernard','Dubois','Thomas','Robert','Richard','Petit','Durand','Leroy','Moreau'], m: ['Lucas','Léo','Gabriel','Louis','Arthur','Jules','Adam','Raphaël','Nathan','Hugo'], f: ['Emma','Jade','Louise','Alice','Chloé','Lina','Léa','Rose','Anna','Inès'] },
    Italy: { s: ['Rossi','Russo','Ferrari','Esposito','Bianchi','Romano','Colombo','Ricci','Marino','Greco'], m: ['Lorenzo','Alessandro','Mattia','Leonardo','Francesco','Tommaso','Riccardo','Gabriele','Edoardo','Diego'], f: ['Sofia','Giulia','Aurora','Beatrice','Alice','Ginevra','Emma','Giorgia','Vittoria','Matilde'] },
    Spain: { s: ['García','Rodríguez','González','Fernández','López','Martínez','Sánchez','Pérez','Gómez','Martín'], m: ['Hugo','Martín','Daniel','Pablo','Alejandro','Lucas','Mateo','Adrián','Álvaro','Diego'], f: ['Lucía','Sofía','Martina','María','Julia','Paula','Valeria','Daniela','Carmen','Noa'] },
    Brazil: { s: ['Silva','Santos','Oliveira','Souza','Rodrigues','Ferreira','Alves','Pereira','Lima','Costa'], m: ['Miguel','Arthur','Heitor','Bernardo','Davi','Théo','Lorenzo','Gabriel','Pedro','Matheus'], f: ['Helena','Alice','Manuela','Valentina','Sophia','Laura','Beatriz','Maria','Yasmin','Júlia'] },
    Russia: { s: ['Ivanov','Smirnov','Kuznetsov','Popov','Vasiliev','Petrov','Sokolov','Mikhailov','Fedorov','Volkov'], m: ['Alexander','Mikhail','Ivan','Dmitri','Maxim','Sergei','Nikolai','Andrei','Alexei','Roman'], f: ['Anastasia','Maria','Sofia','Anna','Victoria','Daria','Polina','Ekaterina','Alena','Ksenia'] },
    India: { s: ['Sharma','Verma','Patel','Gupta','Singh','Kumar','Shah','Mehta','Joshi','Reddy'], m: ['Aarav','Vihaan','Aditya','Arjun','Sai','Reyansh','Krishna','Ishaan','Rohan','Arnav'], f: ['Saanvi','Aanya','Aadhya','Ananya','Pari','Diya','Myra','Riya','Anika','Navya'] },
    Thailand: { s: ['Saetang','Somsak','Boonmee','Charoen','Suwan','Phakdee','Kiat','Srisai','Pongchai','Wong'], m: ['Arthit','Chai','Krit','Nattawut','Prasit','Somchai','Thanawat','Wichai','Apichat','Boonsit'], f: ['Anong','Busaba','Chanida','Kamonchanok','Mali','Naree','Pim','Siriporn','Suchada','Wassana'] },
    Vietnam: { s: ['Nguyễn','Trần','Lê','Phạm','Hoàng','Phan','Vũ','Võ','Đặng','Bùi'], m: ['Minh','Nam','Hùng','Dũng','Long','Quân','Hải','Tuấn','Bảo','Đức'], f: ['Lan','Hoa','Mai','Hương','Linh','Ngọc','Quỳnh','Thảo','Trang','Yến'] },
    Mexico: { s: ['Hernández','García','Martínez','López','González','Pérez','Rodríguez','Sánchez','Ramírez','Cruz'], m: ['Mateo','Santiago','Matías','Diego','Sebastián','Miguel','Ángel','Iker','Alejandro','Emiliano'], f: ['Sofía','Valentina','Regina','María','Camila','Renata','Guadalupe','Ximena','Victoria','Fernanda'] },
    Canada: { s: ['Smith','Brown','Tremblay','Martin','Roy','Gagnon','Lee','Wilson','Johnson','MacDonald'], m: ['Liam','Noah','Oliver','William','Benjamin','Lucas','Henry','Theodore','Jack','Levi'], f: ['Olivia','Emma','Charlotte','Amelia','Sophia','Ava','Mia','Isabella','Riley','Aria'] },
    Australia: { s: ['Smith','Jones','Williams','Brown','Wilson','Taylor','Johnson','White','Martin','Anderson'], m: ['Oliver','Noah','Jack','William','Leo','Lucas','Thomas','Henry','Charlie','Hudson'], f: ['Charlotte','Olivia','Amelia','Isla','Mia','Ava','Grace','Willow','Chloe','Ivy'] },
    Netherlands: { s: ['De Jong','Jansen','De Vries','Van den Berg','Van Dijk','Bakker','Janssen','Visser','Smit','Meijer'], m: ['Daan','Sem','Lucas','Lev','Noud','Bram','Lars','Finn','Jesse','Mees'], f: ['Emma','Sophie','Zoë','Sara','Mila','Tess','Lotte','Lina','Liva','Evi'] },
    Sweden: { s: ['Andersson','Johansson','Karlsson','Nilsson','Eriksson','Larsson','Olsson','Persson','Svensson','Gustafsson'], m: ['Liam','Noah','Lucas','Elias','William','Oliver','Hugo','Matteo','Leo','Charlie'], f: ['Alice','Maja','Lilly','Elsa','Astrid','Wilma','Ebba','Olivia','Alicia','Molly'] },
    Egypt: { s: ['Mohamed','Ahmed','Ali','Hassan','Ibrahim','Mahmoud','Abdelrahman','Said','Khaled','Mostafa'], m: ['Mohamed','Ahmed','Omar','Ali','Youssef','Mahmoud','Karim','Hassan','Khaled','Amr'], f: ['Mariam','Fatma','Aya','Yasmin','Salma','Habiba','Menna','Aisha','Nour','Jana'] },
};

const PLANT_TYPES = ['sunflower','daisy','lavender','mimosa','cactus'];
const COUNTRY_KEYS = Object.keys(NAME_POOLS);

const TZ_MAP: Record<string, string> = {
    China: 'Asia/Shanghai', Japan: 'Asia/Tokyo', Korea: 'Asia/Seoul',
    USA: 'America/New_York', UK: 'Europe/London', Germany: 'Europe/Berlin',
    France: 'Europe/Paris', Italy: 'Europe/Rome', Spain: 'Europe/Madrid',
    Brazil: 'America/Sao_Paulo', Russia: 'Europe/Moscow', India: 'Asia/Kolkata',
    Thailand: 'Asia/Bangkok', Vietnam: 'Asia/Ho_Chi_Minh', Mexico: 'America/Mexico_City',
    Canada: 'America/Toronto', Australia: 'Australia/Sydney', Netherlands: 'Europe/Amsterdam',
    Sweden: 'Europe/Stockholm', Egypt: 'Africa/Cairo',
};

/** mulberry32 确定性随机数生成器 */
function mulberry32(seed: number): () => number {
    let s = seed;
    return () => {
        s = (s + 0x6D2B79F5) | 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** 基于 memberId 确定性生成 NPC（memberId 1001-2000） */
export function generateNpc(memberId: number): Neighbor {
    const rand = mulberry32(memberId * 7919);
    const country = COUNTRY_KEYS[Math.floor(rand() * COUNTRY_KEYS.length)];
    const pool = NAME_POOLS[country];
    const gender = rand() < 0.5 ? 'male' : 'female';
    const surname = pool.s[Math.floor(rand() * pool.s.length)];
    const givenName = gender === 'male'
        ? pool.m[Math.floor(rand() * pool.m.length)]
        : pool.f[Math.floor(rand() * pool.f.length)];
    // 中日韩越：姓+名；其他：FirstName LastName
    const username =
        country === 'China' || country === 'Japan' || country === 'Korea' || country === 'Vietnam'
            ? surname + givenName
            : `${givenName} ${surname}`;

    const personality: Personality = {
        activity: 0.3 + rand() * 0.6,
        sociability: 0.3 + rand() * 0.6,
        plantPreference: PLANT_TYPES[Math.floor(rand() * PLANT_TYPES.length)],
    };

    return {
        memberId,
        username,
        country,
        gender,
        personality,
        activeWindow: { start: '08:00', end: '23:00', timezone: TZ_MAP[country] ?? 'UTC' },
        avatarData: null,
        avatarPreset: npcPresetId(memberId),
    };
}

/** 随机种子类型（与服务端一致） */
const SEED_TYPES = ['sunflower', 'daisy', 'lavender', 'mimosa', 'cactus'] as const;

/** 随机选一个种子类型 */
export function randomSeedType(): string {
    return SEED_TYPES[Math.floor(Math.random() * SEED_TYPES.length)];
}

/** NPC memberId 范围 */
export const NPC_ID_MIN = 1001;
export const NPC_ID_MAX = 2000;
export const NPC_POOL_SIZE = NPC_ID_MAX - NPC_ID_MIN + 1; // 1000

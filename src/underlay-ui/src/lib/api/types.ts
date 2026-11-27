// ========================================================================
// API 类型定义 — 花园社交系统
// ========================================================================

/** NPC 邻居 */
export interface Neighbor {
    memberId: number;
    username: string;
    country: string;
    gender: string;
    personality: Personality;
    activeWindow: ActiveWindow;
    /** 服务端持久化的 aa-avatar selection JSON；与 avatarPreset 二选一。 */
    avatarData: string | null;
    /** 作者预设 ID；客户端只从已验证 bundled selection 派生固定颜色。 */
    avatarPreset?: string;
}

/** 性格 */
export interface Personality {
    activity: number;      // 活跃度 0-1
    sociability: number;   // 社交倾向 0-1
    plantPreference: string; // 偏好植物类型
}

/** 活跃窗口（模拟时区） */
export interface ActiveWindow {
    start: string;   // "09:00"
    end: string;     // "23:00"
    timezone: string; // "Asia/Tokyo"
}

/** 访客请求结果 */
export interface VisitRequest {
    visitor: Neighbor;
    broughtSeed: string;
}

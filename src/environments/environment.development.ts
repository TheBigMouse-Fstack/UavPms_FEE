export const environment = {
  apiBaseUrl: 'https://uavpms.ddns.net/api/v1',
  fallbackApiBaseUrl: 'https://uavpms.duckdns.org/api/v1',
  notificationsHubUrl: 'https://uavpms.ddns.net/hubs/notifications',
  fallbackNotificationsHubUrl: 'https://uavpms.duckdns.org/hubs/notifications',
  dashboardPollIntervalMs: 30_000,
  /**
   * Origin kho media của hệ thống (MinIO `MINIO_PUBLIC_BASE_URL` trong .env máy chủ), ví dụ `https://media.example.vn`.
   * FE chỉ hiển thị ảnh/video khảo sát từ origin của trang, của API và các origin trong danh sách này.
   */
  trustedMediaOrigins: ['https://uav-minio.duckdns.org'] as readonly string[],
  mqttTelemetry: {
    brokerUrl: 'wss://fff1a88e.ala.us-east-1.emqxsl.com:8084/mqtt',
    /** `{droneCode}` được thay bằng mã UAV của nhiệm vụ (ví dụ `drone/UAV-KCNC-01/telemetry`). */
    topicTemplate: 'drone/{droneCode}/telemetry',
    username: 'drone10',
    password: 'drone1010',
  },
};

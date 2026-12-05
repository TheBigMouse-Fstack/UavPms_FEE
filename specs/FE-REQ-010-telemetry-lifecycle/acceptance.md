# Tiêu chí nghiệm thu FE-REQ-010

1. Nhiệm vụ `Ready`/chưa bắt đầu và `Completed` không kết nối MQTT, không hiện thanh số liệu telemetry hay nút tới vị trí UAV.
2. Nhiệm vụ `InProgress` trên màn tổng quan mới kết nối và hiển thị telemetry.
3. Chuyển từ `InProgress` sang `Completed` ngắt MQTT, xóa dữ liệu đang nhớ và ẩn marker/số liệu telemetry; nhãn hiển thị đã dừng.
4. Sau thao tác Bắt đầu, frontend đọc lại trạng thái và thời điểm thật từ backend trước khi bật kết nối telemetry.

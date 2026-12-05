# FE-REQ-010 Telemetry theo vòng đời nhiệm vụ

- Chỉ kết nối MQTT để nhận telemetry trên màn tổng quan của nhiệm vụ có trạng thái thật `InProgress` từ backend.
- Khi nhiệm vụ chưa bắt đầu, đã hoàn thành hoặc rời màn tổng quan, ngắt kết nối và xóa dữ liệu telemetry đang giữ trong bộ nhớ để không hiện vị trí UAV cũ.
- Bắt đầu nhiệm vụ thành công phải tải lại trạng thái backend; không tự gán giờ bắt đầu. Hoàn thành thành công đổi trạng thái để dừng telemetry ngay và tải lại nhiệm vụ.

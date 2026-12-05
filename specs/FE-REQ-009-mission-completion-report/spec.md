# FE-REQ-009 Hoàn thành và báo cáo nhiệm vụ

- Khi nhiệm vụ đang thực hiện, chỉ cho hoàn thành khi backend xác nhận có ảnh hoặc video của nhiệm vụ đã phân tích thành công. Một kết quả không có bất thường vẫn đủ điều kiện.
- Tiến trình dùng trạng thái thực của nhiệm vụ, của tệp và của các phát hiện. Thẩm định được phép không áp dụng khi kết quả đã phân tích không có bất thường. Phiếu bảo trì không quyết định tiến trình.
- Báo cáo tổng hợp bỏ trạng thái phê duyệt khỏi giao diện. Báo cáo một nhiệm vụ có màn riêng lấy toàn bộ hồ sơ theo mã định danh nhiệm vụ, có quyền xem và xuất tệp theo khu vực.
- Form lập báo cáo có loại theo khuyết tật và theo nhiệm vụ. Loại theo khuyết tật giữ các trường hiện hành. Loại theo nhiệm vụ chọn đúng một nhiệm vụ, chỉnh khoảng ngày trong plannedStart/plannedEnd thật, chỉ nhập ghi chú; backend tự tạo tiêu đề, nội dung và kiểm tra lại khoảng ngày.

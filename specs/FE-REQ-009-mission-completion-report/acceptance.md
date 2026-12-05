# Tiêu chí nghiệm thu FE-REQ-009

1. Trống, đang xử lý hoặc không đọc được trạng thái tệp thì nút Hoàn thành bị khóa và hiện đúng lý do. Phản hồi phân tích thành công từ backend mới mở nút.
2. Nhiệm vụ đã hoàn thành, có kết quả phân tích thành công và không có bất thường lên đủ tiến độ. Phát hiện chờ thẩm định vẫn hiện đang chờ, phát hiện bị bác được tính là đã xử lý.
3. Danh sách báo cáo chỉ lọc tìm kiếm/khu vực. Nút Báo cáo nhiệm vụ mở hồ sơ riêng theo mission ID. Nếu endpoint nháp chưa có thì hiển thị lỗi rõ ràng.
4. Chọn loại theo khuyết tật giữ tiêu đề, ngày, khu vực và ghi chú. Chọn loại theo nhiệm vụ chỉ hiện chọn nhiệm vụ, ngày trong giới hạn nhiệm vụ và ghi chú; không gửi tiêu đề hay khu vực tự tạo.
5. Thiếu plannedStart/plannedEnd, ngày ngoài phạm vi, hoặc chưa chọn nhiệm vụ thì không gửi yêu cầu. Lỗi 403/404/501 từ backend được hiển thị; POST thành công mới thông báo đã tạo và làm mới danh sách.

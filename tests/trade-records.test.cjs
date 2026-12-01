const assert = require('node:assert/strict');
const { test } = require('node:test');

test('거래 조건을 대조하고 예매 정가는 양도가에서 제외한다', async () => {
  const { compareTrade } = await import('../assets/trade-records.mjs');
  const results = compareTrade({
    listing: '공연: 온도 페스티벌\n회차: 12월 19일 19:00\n좌석: A구역 5열 12번\n양도가: 80,000원',
    dm: '양도는 8만 원\n전달 기한: 12월 18일 20:00',
    booking: '공연명: 온도 페스티벌\n공연일시: 2026년 12월 20일 오후 7시\n좌석: A구역 5열 12번\n가격: 100,000원',
  });
  assert.deepEqual(results.map(result => result.status), ['입력값 일치', '불일치', '입력값 일치', '입력값 일치', '자료 부족']);
  assert.equal(results[3].entries.length, 2);
});

test('같은 자료에서 서로 다른 값이 나오면 추가 확인으로 표시한다', async () => {
  const { compareTrade } = await import('../assets/trade-records.mjs');
  const seats = compareTrade({ dm: '좌석: A열\n좌석: B열' }).find(item => item.label === '좌석');
  assert.equal(seats.status, '추가 확인');
});

test('예매처 주소는 정확한 호스트를 비교하고 인증번호 요청을 표시한다', async () => {
  const { inspectLinks } = await import('../assets/trade-records.mjs');
  const signals = inspectLinks({
    issuer: 'yes24', link: 'https://ticket.yes24.com/',
    dm: 'https://ticket.yes24.com.example.invalid/ 예매 링크에서 인증번호를 입력해 주세요.',
  });
  assert.deepEqual(signals.map(signal => signal.title), ['예매처 주소 일부 확인', '예매처 주소와 다름', '인증번호 요청 표현']);
});

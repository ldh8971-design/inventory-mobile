param([Parameter(Mandatory=$true)][string]$RequestFile)
$ErrorActionPreference = 'Stop'
$request = Get-Content -LiteralPath $RequestFile -Raw -Encoding UTF8 | ConvertFrom-Json
$excel = $null
$book = $null
try {
    $excel = New-Object -ComObject Excel.Application
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.AskToUpdateLinks = $false
    $book = $excel.Workbooks.Open($request.path, 0, $false)
    if ($book.ReadOnly) { throw '원본 파일이 읽기 전용으로 열렸습니다. Excel에서 닫고 다시 실행하세요.' }
    $sheet = $book.Worksheets.Item('재고현황')
    $row = [int]$request.row
    $mode = if ($null -ne $request.mode -and [string]$request.mode -ne '') { [string]$request.mode } else { 'update' }

    if ($mode -eq 'insert') {
        $existingNum = [string]$sheet.Cells.Item($row, 3).Text
        if ($existingNum.Trim() -ne '') {
            throw "초도품 추가 대상 행(${row}행)에 이미 데이터가 있어 반영을 중단했습니다."
        }
        if ($row -gt 3) {
            # Copy visual formatting (borders, font, alignment, date format) from the previous data row
            $srcRange = $sheet.Range($sheet.Cells.Item($row - 1, 1), $sheet.Cells.Item($row - 1, 24))
            $dstRange = $sheet.Range($sheet.Cells.Item($row, 1), $sheet.Cells.Item($row, 24))
            [void]$srcRange.Copy()
            [void]$dstRange.PasteSpecial(-4122) # xlPasteFormats
        }
    } else {
        if ([string]$sheet.Cells.Item($row, 3).Text -ne [string]$request.number) {
            throw '재고번호가 변경되어 반영을 중단했습니다.'
        }
        foreach ($check in $request.checks) {
            $actual = $sheet.Cells.Item($row, [int]$check.column).Value2
            $expected = $check.value
            $numeric = (@('date', 'number') -contains $check.kind) -or (@(18, 23) -contains [int]$check.column)
            $actualIsNumber = $actual -is [double] -or $actual -is [decimal] -or $actual -is [int] -or $actual -is [long]
            $expectedIsNumber = $expected -is [double] -or $expected -is [decimal] -or $expected -is [int] -or $expected -is [long]
            if ($numeric -and $actualIsNumber -and $expectedIsNumber) {
                $matches = [decimal]$actual -eq [decimal]$expected
            } else {
                if ($null -eq $actual) { $actual = '' }
                if ($null -eq $expected) { $expected = '' }
                $matches = [string]$actual -ceq [string]$expected
            }
            if (-not $matches) { throw "엑셀 ${row}행 $($check.column)열 값이 변경되어 반영을 중단했습니다." }
        }
    }

    foreach ($change in $request.changes) {
        $cell = $sheet.Cells.Item($row, [int]$change.column)
        if ($change.kind -eq 'number') {
            $cell.Value2 = [double]$change.value
        } elseif ($change.kind -eq 'date') {
            $cell.Value2 = [double]$change.value
            if ([string]$cell.NumberFormat -eq 'General') {
                $cell.NumberFormat = 'yyyy-mm-dd'
            }
        } else {
            $value = [string]$change.value
            if ($value.StartsWith('=')) { $value = "'" + $value }
            $cell.Value2 = $value
        }
    }

    if ($mode -eq 'insert') {
        # Auto-expand COUNTA(C3:C...) summary formula in Y1 if present
        $countCell = $sheet.Cells.Item(1, 25)
        $formula = [string]$countCell.Formula
        if ($formula -match '^=COUNTA\(C3:C(\d+)\)$') {
            $endRow = [int]$Matches[1]
            if ($row -gt $endRow) {
                $countCell.Formula = "=COUNTA(C3:C$row)"
            }
        }
    }

    $book.Save()
    Write-Output 'OK'
} finally {
    if ($null -ne $book) { $book.Close($false); [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($book) }
    if ($null -ne $excel) { $excel.Quit(); [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($excel) }
}

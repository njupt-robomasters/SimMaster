ENTRY(Reset_Handler)
MEMORY
{
  FLASH (rx)  : ORIGIN = FLASH_BASE, LENGTH = FLASH_LENGTH
  RAM   (rwx) : ORIGIN = RAM_BASE, LENGTH = RAM_LENGTH
}
_stack = ORIGIN(RAM) + LENGTH(RAM);
SECTIONS
{
  .vectors : { KEEP(*(.vectors)) } > FLASH
  .text : { *(.text*) *(.rodata*) . = ALIGN(4); } > FLASH
  .ARM.exidx : { *(.ARM.exidx*) } > FLASH
  .report (NOLOAD) : {
    _sbss = .;
    KEEP(*(.report))
    . = ORIGIN(RAM) + 256;
  } > RAM
  .bss (NOLOAD) : {
    *(.bss*) *(COMMON)
    . = ALIGN(8);
    _ebss = .;
  } > RAM
  .data : {
    _sdata = .;
    *(.data*)
    . = ALIGN(4);
    _edata = .;
  } > RAM AT > FLASH
  _sidata = LOADADDR(.data);
  end = .;
  ASSERT(_edata + 4096 <= _stack, "fixture exceeds RAM")
}

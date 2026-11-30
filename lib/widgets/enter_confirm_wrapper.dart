// lib/widgets/enter_confirm_wrapper.dart

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

/// Envolve qualquer modal de confirmação para permitir confirmar com a tecla Enter
/// (ou Numpad Enter) independentemente de qual campo esteja focado.
/// Shift+Enter permanece livre para quebra de linha em campos multilinha.
class EnterConfirmWrapper extends StatefulWidget {
  final VoidCallback? onConfirm;
  final Widget child;

  const EnterConfirmWrapper({
    super.key,
    required this.onConfirm,
    required this.child,
  });

  @override
  State<EnterConfirmWrapper> createState() => _EnterConfirmWrapperState();
}

class _EnterConfirmWrapperState extends State<EnterConfirmWrapper> {
  @override
  void initState() {
    super.initState();
    HardwareKeyboard.instance.addHandler(_handleKeyEvent);
  }

  @override
  void dispose() {
    HardwareKeyboard.instance.removeHandler(_handleKeyEvent);
    super.dispose();
  }

  bool _handleKeyEvent(KeyEvent event) {
    if (!mounted || widget.onConfirm == null) return false;
    final route = ModalRoute.of(context);
    if (route != null && !route.isCurrent) return false;

    if (event is KeyDownEvent &&
        (event.logicalKey == LogicalKeyboardKey.enter ||
            event.logicalKey == LogicalKeyboardKey.numpadEnter)) {
      if (HardwareKeyboard.instance.isShiftPressed) {
        return false;
      }
      widget.onConfirm!.call();
      return true;
    }
    return false;
  }

  @override
  Widget build(BuildContext context) => widget.child;
}

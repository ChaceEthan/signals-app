import 'package:flutter/material.dart';

void main() {
  runApp(const MyApp());
}

class MyApp extends StatelessWidget {
  const MyApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      title: 'ForexWise Signals',
      home: Scaffold(
        appBar: AppBar(
          title: const Text('ForexWise Signals Login'),
        ),
        body: const Center(
          child: Text(
            'Login Screen Placeholder',
            style: TextStyle(fontSize: 20),
          ),
        ),
      ),
    );
  }
}
